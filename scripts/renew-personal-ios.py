#!/usr/bin/env python3
"""Retain a Personal Team iOS installation with the same app and Keychain identity."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile


LABEL = "dev.codexpocket.personal-renewal"
SUPPORT = Path.home() / "Library/Application Support/Codex Pocket Signing"
BUNDLE = "dev.codexpocket.app"
WINDOW = timedelta(days=2)

# Only this minimal target is built by the job, to ask Xcode to fetch a profile.
# The phone always gets the pinned Codex Pocket payload, never this target.
PROJECT = """{
 archiveVersion = 1; objectVersion = 56;
 objects = {
  A00000000000000000000001 = {isa = PBXProject; buildConfigurationList = A00000000000000000000002; compatibilityVersion = "Xcode 14.0"; mainGroup = A00000000000000000000003; targets = (A00000000000000000000004); };
  A00000000000000000000002 = {isa = XCConfigurationList; buildConfigurations = (A00000000000000000000005); defaultConfigurationName = Release; };
  A00000000000000000000003 = {isa = PBXGroup; children = (A00000000000000000000006, A00000000000000000000007); sourceTree = "<group>"; };
  A00000000000000000000004 = {isa = PBXNativeTarget; buildConfigurationList = A00000000000000000000008; buildPhases = (A00000000000000000000009); dependencies = (); name = Profile; productName = Profile; productReference = A00000000000000000000007; productType = "com.apple.product-type.application"; };
  A00000000000000000000005 = {isa = XCBuildConfiguration; name = Release; buildSettings = {SDKROOT = iphoneos; IPHONEOS_DEPLOYMENT_TARGET = 17.0; }; };
  A00000000000000000000006 = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.c; path = main.c; sourceTree = "<group>"; };
  A00000000000000000000007 = {isa = PBXFileReference; explicitFileType = wrapper.application; path = Profile.app; sourceTree = BUILT_PRODUCTS_DIR; };
  A00000000000000000000008 = {isa = XCConfigurationList; buildConfigurations = (A0000000000000000000000A); defaultConfigurationName = Release; };
  A00000000000000000000009 = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (A0000000000000000000000B); runOnlyForDeploymentPostprocessing = 0; };
  A0000000000000000000000A = {isa = XCBuildConfiguration; name = Release; buildSettings = {CODE_SIGN_STYLE = Automatic; GENERATE_INFOPLIST_FILE = YES; PRODUCT_NAME = Profile; TARGETED_DEVICE_FAMILY = 1; }; };
  A0000000000000000000000B = {isa = PBXBuildFile; fileRef = A00000000000000000000006; };
 }; rootObject = A00000000000000000000001;
}"""


def run(command, timeout=35):
    proc = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if proc.returncode:
        message = (proc.stderr + proc.stdout).decode(errors="replace")
        useful = [line.strip() for line in message.splitlines() if "error:" in line.lower()]
        raise RuntimeError(f'{Path(command[0]).name}: ' + "\n".join((useful or message.splitlines())[-5:]))
    return proc.stdout


def dev(args, device, timeout=20):
    with tempfile.TemporaryDirectory() as td:
        report = Path(td) / "report.json"
        run(["/usr/bin/xcrun", "devicectl", "device", *args, "--device", device,
             "--timeout", str(timeout), "--json-output", str(report)], timeout=timeout + 10)
        return json.loads(report.read_text())["result"]


def profile(path):
    return plistlib.loads(run(["/usr/bin/security", "cms", "-D", "-i", str(path)]))


def entitlements(app):
    return plistlib.loads(run(["/usr/bin/codesign", "-d", "--entitlements", ":-", str(app)]))


def expiration(data):
    return data["ExpirationDate"].replace(tzinfo=timezone.utc)


def valid_scope(data, team, device):
    return (data.get("TeamIdentifier") == [team]
            and data.get("Entitlements", {}).get("application-identifier") == f"{team}.{BUNDLE}"
            and data.get("Entitlements", {}).get("get-task-allow") is True
            and device in data.get("ProvisionedDevices", []))


def installed_app(device):
    apps = dev(["info", "apps", "--bundle-id", BUNDLE], device)["apps"]
    if len(apps) != 1 or apps[0]["bundleIdentifier"] != BUNDLE or not apps[0].get("builtByDeveloper"):
        raise RuntimeError("没有找到要覆盖的原开发版；不会执行全新安装。")
    return apps[0]


def write_state(state):
    temp = SUPPORT / ".state.tmp"
    temp.write_text(json.dumps(state))
    os.replace(temp, SUPPORT / "state.json")


@contextmanager
def shelve_cached_profiles(team):
    paths = [Path.home() / "Library/Developer/Xcode/UserData/Provisioning Profiles",
             Path.home() / "Library/MobileDevice/Provisioning Profiles"]
    backup = Path(tempfile.mkdtemp(prefix="profiles-", dir=SUPPORT))
    moved = []
    try:
        for directory in paths:
            for path in directory.glob("*.mobileprovision"):
                try:
                    data = profile(path)
                except (RuntimeError, ValueError):
                    continue
                if (data.get("TeamIdentifier") == [team]
                        and data.get("Entitlements", {}).get("application-identifier") == f"{team}.{BUNDLE}"):
                    saved = backup / f"{len(moved)}-{path.name}"
                    path.rename(saved)
                    moved.append((path, saved))
        yield
    finally:
        # Local backup only. An Xcode replacement at the same path takes priority.
        for path, saved in moved:
            if not path.exists():
                saved.rename(path)
        shutil.rmtree(backup)


def fetch_profile(team, device, previous):
    with tempfile.TemporaryDirectory(prefix="build-", dir=SUPPORT) as td:
        root = Path(td)
        project = root / "Signing.xcodeproj"
        project.mkdir()
        (project / "project.pbxproj").write_text(PROJECT)
        (root / "main.c").write_text("int main(void) { return 0; }\n")
        with shelve_cached_profiles(team):
            run(["/usr/bin/xcodebuild", "-project", str(project), "-target", "Profile", "-sdk", "iphoneos",
                 "-configuration", "Release", "-allowProvisioningUpdates",
                 f"DEVELOPMENT_TEAM={team}", f"PRODUCT_BUNDLE_IDENTIFIER={BUNDLE}",
                 f"CONFIGURATION_BUILD_DIR={root / 'output'}", f"OBJROOT={root / 'obj'}", "build"], timeout=180)
            path = root / "output/Profile.app/embedded.mobileprovision"
            candidate = profile(path)
            now = datetime.now(timezone.utc)
            if (not valid_scope(candidate, team, device) or expiration(candidate) <= previous
                    or expiration(candidate) <= now + timedelta(days=3)):
                raise RuntimeError("Xcode 尚未返回有效期更长、可用于这台 iPhone 的同身份描述文件；原安装保留。")
            staged = root / "verified.mobileprovision"
            shutil.copyfile(path, staged)
            staged.replace(SUPPORT / "new.mobileprovision")


def refresh(state, force=False):
    device, team = state["device"], state["team"]
    previous = datetime.fromisoformat(state["expiry"])
    remaining = previous - datetime.now(timezone.utc)
    if not force and remaining > WINDOW:
        if sys.stdout.isatty():
            print("签名仍有效，到期前两天再续。", flush=True)
        return
    pending = SUPPORT / "new.mobileprovision"
    if not pending.exists() or expiration(profile(pending)) <= max(previous, datetime.now(timezone.utc) + timedelta(days=3)):
        fetch_profile(team, device, previous)
    candidate = profile(pending)
    if not valid_scope(candidate, team, device) or expiration(candidate) <= previous:
        raise RuntimeError("描述文件与原安装身份不一致。")
    certs = {hashlib.sha1(cert).hexdigest().upper() for cert in candidate["DeveloperCertificates"]}
    available = run(["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"]).decode()
    identity = state["certificate"]
    if identity not in certs or identity not in available:
        raise RuntimeError("原签名证书不可用；暂停覆盖，避免新的信任或钥匙串问题。")
    old = installed_app(device)
    if old["url"] != state["installedURL"]:
        raise RuntimeError("手机上已换了安装包；暂停自动覆盖，避免装回旧版。")
    if not force and remaining > timedelta(hours=12):
        if any((p.get("executable") or "").endswith("/CodexPocket.app/CodexPocket")
               for p in dev(["info", "processes"], device)["runningProcesses"]):
            print("App 尚在运行，稍后再试。", flush=True)
            return
    with tempfile.TemporaryDirectory(prefix="signed-", dir=SUPPORT) as td:
        app = Path(td) / "CodexPocket.app"
        shutil.copytree(SUPPORT / "Pinned.app", app, symlinks=True)
        signed_entitlements = entitlements(app)
        if (signed_entitlements != state["entitlements"]
                or signed_entitlements.get("application-identifier") != f"{team}.{BUNDLE}"):
            raise RuntimeError("App 或钥匙串身份改变，覆盖已取消。")
        xcent = Path(td) / "app.xcent"
        xcent.write_bytes(plistlib.dumps(signed_entitlements))
        shutil.copyfile(pending, app / "embedded.mobileprovision")
        run(["/usr/bin/codesign", "--force", "--sign", identity, "--entitlements", str(xcent),
             "--generate-entitlement-der", "--timestamp=none", str(app)])
        run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)])
        if entitlements(app) != state["entitlements"] or installed_app(device)["url"] != old["url"]:
            raise RuntimeError("重新检查时发现签名或设备上的安装已改变。")
        dev(["install", "app", str(app)], device, timeout=70)
        updated = installed_app(device)
        if (updated["version"], updated["bundleVersion"]) != (old["version"], old["bundleVersion"]):
            raise RuntimeError("没有收到原 App 的覆盖安装确认。")
        state["installedURL"] = updated["url"]
        state["expiry"] = expiration(candidate).isoformat()
        write_state(state)
        pending.unlink()
        print("已覆盖安装，有效期至 " + expiration(candidate).astimezone().isoformat(), flush=True)


def prepare(app, device, team):
    if (SUPPORT / "state.json").exists():
        raise RuntimeError("已有续签配置，保留当前基线。")
    installed = installed_app(device)
    info = plistlib.loads((app / "Info.plist").read_bytes())
    signed = entitlements(app)
    old = profile(app / "embedded.mobileprovision")
    if (not valid_scope(old, team, device) or signed.get("application-identifier") != f"{team}.{BUNDLE}"
            or info.get("CFBundleIdentifier") != BUNDLE or info.get("CFBundleShortVersionString") != installed["version"]
            or info.get("CFBundleVersion") != installed["bundleVersion"]
            or any(any((app / name).glob("*")) for name in ("PlugIns", "Watch"))):
        raise RuntimeError("构建包、原安装或签名身份不一致；没有建立续签基线。")
    with tempfile.TemporaryDirectory() as td:
        cert = Path(td) / "cert"
        run(["/usr/bin/codesign", "-d", f"--extract-certificates={cert}", str(app)])
        fingerprint = hashlib.sha1(Path(str(cert) + "0").read_bytes()).hexdigest().upper()
    if fingerprint not in {hashlib.sha1(c).hexdigest().upper() for c in old["DeveloperCertificates"]}:
        raise RuntimeError("原安装包与描述文件证书不一致。")
    # Recent Xcode versions embed this Swift back-deployment library. It has
    # its own signature, which stays valid when the outer profile is renewed.
    run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)])
    for library in (app / "Frameworks").glob("*"):
        if library.name != "libswiftCompatibilitySpan.dylib" or library.is_symlink() or not library.is_file():
            raise RuntimeError("无法为该内嵌组件建立续签基线。")
        requirement = f'identifier "com.apple.dt.runtime.swiftCompatibilitySpan" and certificate leaf = H"{fingerprint}"'
        run(["/usr/bin/codesign", "--verify", "--strict", "-R", "=" + requirement, str(library)])
    shutil.copytree(app, SUPPORT / "Pinned.app", symlinks=True)
    shutil.copyfile(Path(__file__), SUPPORT / "renew.py")
    write_state(dict(device=device, team=team, expiry=expiration(old).isoformat(),
                     certificate=fingerprint, installedURL=installed["url"], entitlements=signed))


def register():
    script = SUPPORT / "renew.py"
    source = Path(__file__).resolve()
    spec = dict(Label=LABEL, ProgramArguments=["/usr/bin/python3", str(script), "run"],
                RunAtLoad=True, StartInterval=15 * 60, StandardOutPath=str(SUPPORT / "renew.log"),
                StandardErrorPath=str(SUPPORT / "renew.log"))
    folder = Path.home() / "Library/LaunchAgents"
    folder.mkdir(exist_ok=True)
    path = folder / (LABEL + ".plist")
    existing = plistlib.loads(path.read_bytes()) if path.exists() else None
    if existing and (existing.get("Label") != LABEL or existing.get("ProgramArguments") != spec["ProgramArguments"]):
        raise RuntimeError("已有不同的启动任务配置，未覆盖。")
    if source != script.resolve():
        staged = SUPPORT / ".renew.py.tmp"
        shutil.copyfile(source, staged)
        staged.replace(script)
    domain = f"gui/{os.getuid()}"
    target = f"{domain}/{LABEL}"
    loaded = subprocess.run(["/bin/launchctl", "print", target], stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL).returncode == 0
    if loaded and existing == spec:
        return
    if loaded:
        run(["/bin/launchctl", "bootout", target])
    staged = path.with_suffix(".tmp")
    staged.write_bytes(plistlib.dumps(spec))
    staged.replace(path)
    run(["/bin/launchctl", "bootstrap", domain, str(path)])


def main():
    command = argparse.ArgumentParser()
    command.add_argument("action", choices=["prepare", "run", "enable", "status"])
    command.add_argument("--app", type=Path)
    command.add_argument("--device")
    command.add_argument("--team")
    command.add_argument("--now", action="store_true", help="强制验证一次，不等到期窗口。")
    args = command.parse_args()
    os.umask(0o077)
    SUPPORT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (SUPPORT / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.action == "prepare":
            if not (args.app and args.device and args.team):
                command.error("prepare requires --app, --device and --team")
            prepare(args.app, args.device, args.team)
        else:
            state = json.loads((SUPPORT / "state.json").read_text())
            if args.action == "enable":
                register()
            elif args.action == "status":
                print("当前到期：" + datetime.fromisoformat(state["expiry"]).astimezone().isoformat())
            else:
                refresh(state, args.now)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired) as exc:
        print(f"[{datetime.now().astimezone().isoformat()}] {exc}", file=sys.stderr)
        sys.exit(1)

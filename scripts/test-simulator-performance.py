#!/usr/bin/env python3
"""Run isolated demo performance/interaction tests serially across simulators.

No real SSH account, conversation, queue, goal or reset card is used. XCTest
clock measurements include automation overhead; simulator metrics are not
physical-device frame-rate guarantees.
"""
import argparse
import json
from pathlib import Path
import subprocess


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--device", action="append", required=True, help="Simulator UUID (repeatable)")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--derived-data", default="/tmp/CodexPocketReleaseQA")
    parser.add_argument("--test", action="append", help="ChatUITests method name; omit for the full interaction matrix")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    args.output.mkdir(parents=True, exist_ok=True)
    tests = args.test or ["testPerformanceLongHistoryScroll", "testPerformanceKeyboardOnLongHistory",
             "testPerformanceLargeImageColdAndWarmReentry", "testLargeHistoryStartsBoundedAndPullRevealsCachedTurns"]
    results = []
    for index, device in enumerate(args.device):
        bundle = args.output / f"{device}.xcresult"
        log = args.output / f"{device}.log"
        if bundle.exists():
            raise SystemExit(f"Refusing to overwrite existing results: {bundle}")
        print(f"Starting simulator {device}", flush=True)
        command = ["xcodebuild", "-project", "ios/CodexPocket.xcodeproj", "-scheme", "CodexPocket",
                   "-configuration", "Debug", "-destination", f"platform=iOS Simulator,id={device}",
                   "-derivedDataPath", args.derived_data, "CODE_SIGN_IDENTITY=-",
                   "-parallel-testing-enabled", "NO", "-resultBundlePath", str(bundle)]
        command += [f"-only-testing:CodexPocketUITests/ChatUITests/{test}" for test in tests]
        command += ["test" if index == 0 else "test-without-building"]
        with log.open("w") as output:
            result = subprocess.run(command, cwd=root, stdout=output, stderr=subprocess.STDOUT)
        results.append({"device": device, "exit_code": result.returncode, "log": str(log), "bundle": str(bundle)})
        for report in ["metrics", "summary"]:
            with (args.output / f"{device}-{report}.json").open("w") as output:
                subprocess.run(["xcrun", "xcresulttool", "get", "test-results", report, "--path", str(bundle)],
                               stdout=output, check=False)
        print(f"Completed {device}: exit={result.returncode}", flush=True)
        # Only shut down the simulator explicitly selected for this run.
        subprocess.run(["xcrun", "simctl", "shutdown", device], capture_output=True)
        (args.output / "matrix.json").write_text(json.dumps(results, indent=2) + "\n")
        if index == 0 and result.returncode and not bundle.exists():
            break  # No build to reuse after a compilation failure.
    raise SystemExit(0 if all(row["exit_code"] == 0 for row in results) else 1)


if __name__ == "__main__":
    main()

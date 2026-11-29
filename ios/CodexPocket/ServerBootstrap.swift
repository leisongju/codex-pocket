import Foundation

/// Generates bounded SSH commands from a code-only bundle. Runs once per
/// connection; only a different newer release uploads. Pending updates retry
/// readiness without retransmitting the package.
enum ServerBootstrap {
    struct Package: Decodable { let digest: String; let package: String; let revision: Int }
    struct Result: Decodable {
        let state: String
        let note: String?
        var shouldRetry: Bool { state == "pending" || state == "deferred" }
    }
    static func command(path: String, install: Bool) throws -> String {
        guard let scriptURL = Bundle.main.url(forResource: "bootstrap", withExtension: "py", subdirectory: "Server"),
              let packageURL = Bundle.main.url(forResource: "package", withExtension: "json", subdirectory: "Server") else {
            throw PocketError("App 缺少服务器安装包，请重新安装 App")
        }
        let script = try Data(contentsOf: scriptURL).base64EncodedString()
        var request = ["action": install ? "install" : "probe", "path": path]
        let package = try JSONDecoder().decode(Package.self, from: Data(contentsOf: packageURL))
        request["digest"] = package.digest
        request["revision"] = String(package.revision)
        if install {
            request["package"] = package.package
        }
        let payload = try JSONEncoder().encode(request).base64EncodedString()
        // Both substitutions contain base64 only; never interpolate host input
        // into shell code. The path travels inside JSON.
        let python = "import base64;exec(compile(base64.b64decode('" + script + "'),'<pocket-bootstrap>','exec'))"
        let command = "python3 -c " + SSHBridge.quote(python) + " " + SSHBridge.quote(payload)
        guard command.utf8.count < 120_000 else { throw PocketError("服务器安装包超过当前传输限制，请更新 App") }
        return "bash -lc " + SSHBridge.quote(command)
    }
}

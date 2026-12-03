import Foundation
import Security

// Only the parent receiver reads stdout. Never echo item contents in diagnostics.
guard CommandLine.arguments.count == 3, UUID(uuidString: CommandLine.arguments[2]) != nil else { exit(2) }
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "Cloister Agent Inbox OAuth",
    kSecAttrAccount as String: CommandLine.arguments[2]
]
switch CommandLine.arguments[1] {
case "get":
    guard isatty(STDOUT_FILENO) == 0 else { exit(2) }
    var q = query; q[kSecReturnData as String] = true
    var value: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &value)
    if status == errSecItemNotFound { exit(3) }
    guard status == errSecSuccess, let data = value as? Data else { exit(1) }
    FileHandle.standardOutput.write(data)
case "set":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty && data.count < 100000 else { exit(2) }
    let attributes = [kSecValueData as String: data]
    let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
        var item = query; item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {exit(1)}
    } else if status != errSecSuccess {exit(1)}
case "delete":
    let status = SecItemDelete(query as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound { exit(1) }
default: exit(2)
}

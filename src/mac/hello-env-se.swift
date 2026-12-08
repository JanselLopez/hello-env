// hello-env-se: la parte de macOS que toca el Secure Enclave.
// hello-env la compila la primera vez que hace falta (xcrun swiftc) y la guarda
// en ~/Library/Caches/hello-env. Solo hace dos cosas con la clave:
//   create  crea una clave P-256 en el Secure Enclave atada a Touch ID / contraseña
//   agree   pide Touch ID y hace el acuerdo ECDH con una clave pública efímera
// La clave privada nunca sale del Secure Enclave: lo que se guarda en disco
// ("se") es un blob que solo este chip sabe usar.
// Salida: JSON o base64 por stdout. Errores: "ERR=CODIGO mensaje" por stderr, código 2.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

func fail(_ code: String, _ message: String) -> Never {
  FileHandle.standardError.write("ERR=\(code) \(message)".data(using: .utf8)!)
  exit(2)
}

func out(_ text: String) {
  FileHandle.standardOutput.write(text.data(using: .utf8)!)
}

func argument(_ name: String) -> String? {
  let args = CommandLine.arguments
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}

// Pide Touch ID (o la contraseña del Mac) cada vez: contexto nuevo y sin reutilizar.
func authenticate(_ reason: String) -> LAContext {
  let ctx = LAContext()
  ctx.touchIDAuthenticationAllowableReuseDuration = 0
  var canError: NSError?
  guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canError) else {
    fail("NOT_ENROLLED", canError?.localizedDescription ?? "Este Mac no tiene contraseña ni Touch ID configurados")
  }
  let done = DispatchSemaphore(value: 0)
  var ok = false
  var evalError: Error?
  ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
    ok = success
    evalError = error
    done.signal()
  }
  done.wait()
  if !ok {
    if let la = evalError as? LAError, [LAError.Code.userCancel, .appCancel, .systemCancel].contains(la.code) {
      fail("CANCELLED", "Cancelado en Touch ID")
    }
    fail("AUTH_FAILED", evalError?.localizedDescription ?? "No se pudo verificar la identidad")
  }
  return ctx
}

func accessControl() -> SecAccessControl {
  var error: Unmanaged<CFError>?
  guard let acl = SecAccessControlCreateWithFlags(
    nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error
  ) else {
    fail("UNKNOWN", "No se pudo crear el control de acceso: \(String(describing: error?.takeRetainedValue()))")
  }
  return acl
}

func readInput() -> [String: String] {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: String] else {
    fail("BAD_INPUT", "Entrada no válida")
  }
  return obj
}

let op = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
let reason = argument("--reason") ?? "hello-env quiere usar tu clave"

do {
  switch op {
  case "supported":
    out(SecureEnclave.isAvailable ? "yes" : "no")

  case "create":
    guard SecureEnclave.isAvailable else { fail("NOT_SUPPORTED", "Este Mac no tiene Secure Enclave") }
    let ctx = authenticate(reason)
    let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: accessControl(), authenticationContext: ctx)
    let json: [String: String] = [
      "pub": key.publicKey.x963Representation.base64EncodedString(),
      "se": key.dataRepresentation.base64EncodedString(),
    ]
    out(String(data: try JSONSerialization.data(withJSONObject: json), encoding: .utf8)!)

  case "agree":
    let input = readInput()
    guard let se = input["se"].flatMap({ Data(base64Encoded: $0) }),
          let peer = input["peer"].flatMap({ Data(base64Encoded: $0) }) else {
      fail("BAD_INPUT", "Faltan se/peer")
    }
    let ctx = authenticate(reason)
    let key: SecureEnclave.P256.KeyAgreement.PrivateKey
    do {
      key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: se, authenticationContext: ctx)
    } catch {
      fail("WRONG_DEVICE", "La clave guardada no es de este Mac (\(error.localizedDescription))")
    }
    let shared = try key.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: peer))
    out(shared.withUnsafeBytes { Data($0) }.base64EncodedString())

  default:
    fail("BAD_OP", "Operación desconocida: \(op)")
  }
} catch {
  let ns = error as NSError
  if ns.code == Int(errSecUserCanceled) { fail("CANCELLED", "Cancelado en Touch ID") }
  fail("UNKNOWN", "\(ns.domain) \(ns.code): \(ns.localizedDescription)")
}

// Bitwarden puts functions of its own in place of the browser's for passkeys.
const passkeys = navigator.credentials
const create = passkeys.create.bind(passkeys)
passkeys.create = function createWebAuthnCredential(options) {
  return create(options)
}

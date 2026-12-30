// Bitwarden puts functions of its own in place of the browser's for passkeys.
const passkeys = navigator.credentials
passkeys.create = passkeys.create.bind(passkeys)

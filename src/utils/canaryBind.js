const { lookup } = require('node:dns/promises')
const { networkInterfaces } = require('node:os')

// The alias is registered only on the private Pets bridge. Bind auth/business
// listeners to that interface, never to the shared legacy network.
async function canaryBindHost(alias, fallback) {
  if (!alias) return fallback
  if (!['pets-backend-internal', 'pets-gateway-internal'].includes(alias)) {
    throw new Error('Invalid private Pets bind alias')
  }
  const { address } = await lookup(alias, { family: 4 })
  const local = Object.values(networkInterfaces()).flat().some(item =>
    item?.family === 'IPv4' && !item.internal && item.address === address)
  if (!local) throw new Error('Private Pets bind alias is not a local interface')
  return address
}

module.exports = { canaryBindHost }

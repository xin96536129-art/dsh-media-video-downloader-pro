// The hot snapshot is disposable. Retain only this process-local identity for
// navigation, page accounting and delivery. Two opens of identical bytes must
// never share handles, even when the source, owner and digest all match.
const identities = new WeakMap()
export function editionKey(snapshot) {
  let key = identities.get(snapshot)
  if (!key) identities.set(snapshot, key = Object.freeze({}))
  return key
}
export function restoreKey(snapshot, key) { identities.set(snapshot, key) }

# Optional ZCode Remote DOM port

English | [简体中文](remote.zh-CN.md)

`src/quiet/remote.ts` exports `sendZCodeRemote(job, options)` for a trusted host
integration. It is disabled by default and is not registered as a CLI fallback.
No browser package, credential loader, login, pairing, navigation or phone
connection takeover is included.

The caller supplies an already paired dedicated `RemotePage` with Playwright-like
`url()` and `locator(selector)` methods. Locators support `count`, `textContent`,
`inputValue`, `fill`, `click`, and `isEnabled`. They must refer to a background
DOM page, never OS input wrappers. The example selector values are placeholders,
not claims about official HTML. Inspect the authorized page and review selectors
before integration. Each selector must resolve to one element.

The origin allowlist currently contains only `https://zcode.z.ai`. This domain is
established by the official documentation, but the actual paired remote endpoint
may differ. An endpoint outside that exact origin is rejected. Supporting another
origin requires a source review and official evidence. Never copy a paired URL or
its credentials into a shared document.

The integration must implement `acquireExclusive()` with its trusted connection
owner. Its lease binds the exact device and session, has an expiry and a current
`verify()` function. It must establish that no phone connection is displaced.
A boolean in the job or DOM text is insufficient. The stock implementation has no
provider for that evidence, so native Remote use remains unavailable until such
a host integration is supplied. No implicit Playwright import executes arbitrary
modules from user input.

Supply `reserve(actionId)` backed by the Bridge durable job reservation. It returns
true once per action. After filling, failed readback requires reconciliation.
After a click, missing acknowledgement or disconnection returns `DELIVERY_UNKNOWN`
and must never be retried automatically. Successful receipt requires an empty
input and a last submitted message exactly matching the whole assigned prompt.

```ts
import { sendZCodeRemote } from './src/quiet/remote.js';
// All these objects come from a reviewed integration, not model tool arguments.
await sendZCodeRemote(boundJob, {
  enabled: true,
  page: dedicatedPairedBackgroundPage,
  selectors: reviewedSelectors,
  acquireExclusive: () => connectionOwner.acquire(boundJob),
  reserve: (actionId) => durableBridgeReservation(actionId)
});
```

The [official Remote Control guide](https://zcode.z.ai/cn/docs/remote-control)
states that remote selection does not switch the desktop task and that a remote
connection supports one phone controller. This adapter's mock tests prove binding
and refusal behavior only. Installed-page compatibility, independent ownership
proof and delivery latency remain unverified.

# Bundled intermediate CA certificates

**These are NOT trust anchors.** Files here are only _candidates_ for building
a chain when a signature's CMS does not embed its issuing CA and the signer's
certificate has no AIA `caIssuers` URL to download it from. Every
certificate taken from here still has to chain, by a real signature check
(`forge.pki.verifyCertificateChain`), up to a root in `../roots/`. A cert
here that does not chain to a bundled root simply fails the verification.

Never put an intermediate CA in `../roots/`: everything there is trusted
unconditionally, so an intermediate there would keep being trusted even after
its own issuer revoked it.

Lookup order in `certChainVerifier.ts` (`spliceDiscoveredIssuers`): CMS
certificates → bundled root → **this folder** → AIA `caIssuers` download. A
file here wins over the network only if it really signed the child
certificate. If a CA re-keys under the same name, the old file no longer
verifies and the AIA download is tried.

## Provenance

| File            | Subject                                        | Issuer (root in `../roots/`)                     | Valid                   | SHA-256 fingerprint                                                                               | Why bundled                                                                                                                                                                    | Added      |
| --------------- | ---------------------------------------------- | ------------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `cmc-ca-rs.pem` | `C=VN, O=CMC Corporation, CN=CMC-CA RS` (SKI `B3:BC:22:BB:AF:6D:3D:B1:E1:D4:28:5A:24:5D:7C:AE:44:CE:0D:2C`) | `Vietnam National Root CA` (G2, `vnrca256.p7b`) | 2025-04-17 → 2030-04-17 | `90:83:CC:31:66:2D:FE:98:82:C9:89:6D:3F:CD:F6:82:10:1A:00:E8:50:88:26:96:5E:8C:AB:AC:37:1F:96:0E` | Leaf certs issued by CMC-CA RS (e.g. via CAS eSign / VNeID) carry only an OCSP URL in AIA (no `caIssuers`), and the CMS embeds only the leaf, so the chain could not be built. | 2026-12-11 |

Extracted from `CMC-CA_RS.p7b` supplied by the project owner (a PKCS#7 bundle
of this cert plus the G2 root, which is already in `../roots/vnrca256.p7b`, so
only the intermediate is kept). Verified with
`openssl verify -CAfile <G2 root> cmc-ca-rs.pem` → OK.

## Format and manifest

Same as `../roots/`: PEM or PKCS#7 `.p7b`; `*.md` is ignored. After adding or
removing a file run `npm run gen:certs` (also runs before every
`npm run build`) and commit the regenerated
`../generated/intermediateCerts.generated.ts`, which is what Cloudflare
Workers (no filesystem) reads.

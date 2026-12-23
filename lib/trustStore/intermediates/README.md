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

| File                          | Subject                                                                                                     | Issuer (root in `../roots/`)                                                     | Valid                   | SHA-256 fingerprint                                                                               | Why bundled                                                                                                                                                                    | Added      |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `cmc-ca-rs.pem`               | `C=VN, O=CMC Corporation, CN=CMC-CA RS` (SKI `B3:BC:22:BB:AF:6D:3D:B1:E1:D4:28:5A:24:5D:7C:AE:44:CE:0D:2C`) | `Vietnam National Root CA` (G2, `vnrca256.p7b`)                                  | 2025-04-17 → 2030-04-17 | `90:83:CC:31:66:2D:FE:98:82:C9:89:6D:3F:CD:F6:82:10:1A:00:E8:50:88:26:96:5E:8C:AB:AC:37:1F:96:0E` | Leaf certs issued by CMC-CA RS (e.g. via CAS eSign / VNeID) carry only an OCSP URL in AIA (no `caIssuers`), and the CMS embeds only the leaf, so the chain could not be built. | 2026-12-11 |
| `gov-g1-chinh-phu.pem`        | `C=VN, O=Ban Co yeu Chinh phu, CN=Co quan chung thuc so Chinh phu`                                          | `Co quan chung thuc so chuyen dung Chinh phu (RootCA)` (G1, `gov-rootca-g1.crt`) | 2010-03-25 → 2030-03-04 | `75e969c07ba35c29c72bbc1bfb880f20f3891a619b00b77eb02ca6160736a1fe`                                | Ban Cơ yếu sub-CA: its leaf certs may arrive without it in the CMS.                                                                                                            | 2026-12-23 |
| `gov-g1-dang-cong-san.pem`    | `C=VN, O=Ban Co yeu Chinh phu, CN=Co quan chung thuc so Dang Cong san`                                      | G1 (`gov-rootca-g1.crt`)                                                         | 2010-11-08 → 2030-02-26 | `6e218b3ebc2f31b0d03205c64fd7e8920fb47187d37afcdb4cb2bb4178bf4635`                                | Same.                                                                                                                                                                          | 2026-12-23 |
| `gov-g1-bo-tai-chinh.pem`     | `C=VN, O=Ban Co yeu Chinh phu, CN=Co quan chung thuc so Bo Tai chinh`                                       | G1 (`gov-rootca-g1.crt`)                                                         | 2010-03-10 → 2030-03-04 | `a262cfa489dbbe666f8b89fab832547809874d5a06fa9f7a38fc227ebdf40514`                                | Same.                                                                                                                                                                          | 2026-12-23 |
| `gov-g2-co-quan-nha-nuoc.pem` | `C=VN, O=Ban Cơ yếu Chính phủ, CN=CA phục vụ các cơ quan Nhà nước G2`                                       | `RootCA chuyên dùng Chính phủ G2` (`gov-rootca-g2.crt`)                          | 2018-08-22 → 2048-08-14 | `d8cab7a4aef92e6bb2509d7c61cee7b44f3731b2d21074963530277b366fae4b`                                | Same.                                                                                                                                                                          | 2026-12-23 |
| `gov-g2-co-quan-dang.pem`     | `C=VN, O=Ban Cơ yếu Chính phủ, CN=CA phục vụ các cơ quan Đảng G2`                                           | G2 (`gov-rootca-g2.crt`)                                                         | 2018-08-22 → 2048-08-14 | `e4b402e3cb4cacc0a20d21fa49bce76beb4eb47ba7ffb7a8f71c554dbe561a81`                                | Same.                                                                                                                                                                          | 2026-12-23 |
| `gov-g2-dich-vu-phan-mem.pem` | `C=VN, O=Ban Cơ yếu Chính phủ, CN=CA phục vụ cho dịch vụ phần mềm G2`                                       | G2 (`gov-rootca-g2.crt`)                                                         | 2018-08-28 → 2048-08-14 | `40f3072893f35607e48f868de76556905ec9784c3f1c9467de767372556df208`                                | Same.                                                                                                                                                                          | 2026-12-23 |

Extracted from `CMC-CA_RS.p7b` supplied by the project owner (a PKCS#7 bundle
of this cert plus the G2 root, which is already in `../roots/vnrca256.p7b`, so
only the intermediate is kept). Verified with
`openssl verify -CAfile <G2 root> cmc-ca-rs.pem` → OK.

The six `gov-*.pem` files are the Ban Cơ yếu Chính phủ sub-CAs, downloaded
with their roots from the Ban Cơ yếu portal (provenance and checks in
`../roots/README.md`). Their `.crt` downloads are PEM already; saved as `.pem`
because `.gitignore` only lets `*.pem` through in this folder.

## Format and manifest

Same as `../roots/`: PEM or PKCS#7 `.p7b`; `*.md` is ignored. After adding or
removing a file run `npm run gen:certs` (also runs before every
`npm run build`) and commit the regenerated
`../generated/intermediateCerts.generated.ts`, which is what Cloudflare
Workers (no filesystem) reads.

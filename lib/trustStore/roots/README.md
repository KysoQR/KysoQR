# Bundled Root CA certificates

Root CA certificates are **public data by design** — anyone can already download
them from the issuing authority's own website. Bundling them here (instead of
an env var) means they are versioned, reviewable in a PR, and don't need to be
copy-pasted into every deployment's `.env`.

## Provenance

| File           | Downloaded from                                                                                                                                                                                                                                                                                                                                                                            | Date       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `vnrca256.p7b` | Downloaded directly from the official rootca.gov.vn (NEAC) public root list (`.p7b`, PKCS#7 container, "SHA-256-G2" entry) — no conversion needed, `BundledRootStore.ts` reads PKCS#7 directly. Byte-for-byte verified identical (DER comparison) to the cert previously supplied via this project's legacy `TRUSTED_CA_PEM` env var, so the older `.pem` copy was removed as a duplicate. | 2026-09-15 |
| `vnrca-g3.p7b` | Downloaded as-is from the official NEAC public root list (`.p7b`, PKCS#7 container, "SHA-256-G3" entry) — no conversion needed, `BundledRootStore.ts` reads PKCS#7 directly.                                                                                                                                                                                                               | 2026-09    |

Both are self-signed, RSA-4096 / SHA-256 X.509 v3 certificates issued under the
Ministry of Information and Communications.

### Ban Cơ yếu Chính phủ (state-agency PKI, not NEAC)

State agencies sign with "chữ ký số chuyên dùng công vụ" certificates from a
separate PKI run by the Government Cipher Committee (Ban Cơ yếu Chính phủ),
not chained to any NEAC root above. Without these two roots, documents issued
by state agencies (e.g. a business registration certificate signed by a
provincial Department of Finance) fail with `ROOT_NOT_TRUSTED`.

| File                | Subject (CN)                                           | Valid                   | Signature          | SHA-256 (DER)                                                      |
| ------------------- | ------------------------------------------------------ | ----------------------- | ------------------ | ------------------------------------------------------------------ |
| `gov-rootca-g1.crt` | `Co quan chung thuc so chuyen dung Chinh phu (RootCA)` | 2010-03-10 → 2030-03-05 | RSA-2048 / SHA-1   | `f7bc89054cec7f12730d7b8cd3eb7955b163835087e5eb873edfb584763b3f90` |
| `gov-rootca-g2.crt` | `RootCA chuyên dùng Chính phủ G2`                      | 2018-08-22 → 2048-08-14 | RSA-4096 / SHA-256 | `f04ba4b459a7c9a1b971ad9b1cb833e695a80c79aea63b174b66a70edfe2fdb8` |

Both `O=Ban Cơ yếu Chính phủ, C=VN`, self-signed. Downloaded 2026-12-23 from
the Ban Cơ yếu public portal, page "Tải tài nguyên → Chứng thư số và CRL"
(`https://dichvucong.ca.gov.vn/#/page/taitainguyen/CRL`, files served by
`/api/tainguyen/download/<id>`). Checks done before adding them:

- each file's SHA-1 matched the one the portal lists for it;
- G2 is byte-for-byte identical to `http://ca.gov.vn/pki/pub/crt/rootcag2.crt`,
  the `caIssuers` URL its own sub-CAs carry (no such second source was
  reachable for G1);
- `openssl verify` of each root against itself, and of every sub-CA in
  `../intermediates/` against its root: OK;
- a real state-issued PDF (2 signatures under "CA phục vụ các cơ quan Nhà
  nước G2") went from `ROOT_NOT_TRUSTED` to `SIGNED_VALID`.

G1 is kept although it is SHA-1 and older, for the reason below: documents
signed under it must stay verifiable.

## ⚠️ Append-only — never delete a root just because a newer one exists

`vnrca256.p7b` (G2) and `vnrca-g3.p7b` (G3) are **two entirely independent
certificates** (different serial number, different keypair, different validity
window) — G3 is **not** a renewal of G2, and it does not replace it.

A document signed and chain-verified through G2 while G2 was a recognized
trust anchor must **stay verifiable forever**, even after G3 becomes the
"current" root for new signings — the exact same principle already applied to
leaf-certificate expiry in this project (a signature is judged against
`signingTime`, not against "now"). Removing G2 from this folder once G3 exists
would silently break verification of every document legitimately signed under
G2 in the past.

**Only remove a root file for an actual security incident** (the CA's private
key is compromised, or the root is formally revoked by its issuer) — never
just because a newer generation was added. When in doubt, add a new file;
don't delete an old one.

## Format

Either plain PEM (`-----BEGIN CERTIFICATE-----...`) or PKCS#7 (`.p7b`, DER) is
accepted — see `BundledRootStore.ts`. If a future NEAC download comes as
`.p7b`, drop it in as-is; no manual `openssl` conversion needed.

## Generated manifest (Cloudflare Workers has no real filesystem)

`lib/trustStore/generated/rootCerts.generated.ts` is a committed, auto-generated
base64 snapshot of every file in this folder, produced by
`scripts/generateCertManifest.js`. `BundledRootStore.ts` loads the **union** of
this folder read live via `fs.readdirSync` (VPS, tests, local dev) and that
snapshot — so a Cloudflare Workers deployment (no real filesystem at runtime)
still gets a working trust store from whatever was baked in at the last build.

Regenerate after adding/removing a file here: `npm run gen:certs` (also runs
automatically before every `npm run build`). Commit the regenerated file
together with the cert file change.

# iGARO continuity archive

This folder is the public archive that the iGARO `/continuity` page points to. It is for people who
need to check an iGARO credential after iGARO has stopped, or after an institution has left.

## What goes here

Before any institution leaves iGARO, and before iGARO shuts down, we add:

- the **platform public keys**, the keys iGARO uses to sign final status lists (public keys only), and
- for each institution that has left, the **fingerprint (SHA-256) of its final status list**.

Nothing is here yet, because no institution has left. There are no placeholder files on purpose: a file that looked like a key but
was not one would be worse than no file. This folder never holds private keys, passwords, personal data or secrets.

## How to check

1. Get the credential file (`credential.json`) from the holder, who downloaded it from their private page and can share it
   (iGARO offers no public download of it), the institution's final status list with its `.sig.json` signature file next to it,
   and the platform keys file from this folder.
2. Read the institution's fingerprint from this folder and pass it to the tool, so it refuses any other list:

```
node tools/verify-cli/dist/bin.js credential.json \
  --status-snapshot igaro-status-INSTITUTION-TIME.json \
  --platform-keys platform-keys.json \
  --expect-sha256 FINGERPRINT_FROM_THE_README
```

The tool makes no calls to iGARO. It does not check the timestamp itself: use the standard OpenTimestamps tool on the `.ots` file.
Options and exit codes are in `docs/continuity.md` and on the `/developers` page.

A final status list shows each credential's status on the list's date only. If a holder's data was erased after that date, the
list is not changed: the holder's original credential file can still check as valid "as of" that date, and an erased credential
file checks as failed. See `docs/continuity.md`, section 4, "Erased holders".

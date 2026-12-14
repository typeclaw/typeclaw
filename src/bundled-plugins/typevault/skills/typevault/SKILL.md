---
name: typevault
description: Use secrets from this agent's TypeVault vault without putting them in the transcript. Use when a task needs an API key, password, token, OAuth credential, SSH key or TOTP code that lives in the vault or in a project's `.typevault/`, when asked to join a project's vault, or when the user mentions TypeVault, the vault, or storing a secret.
---

# TypeVault

This agent keeps secrets in its own TypeVault vault. The `typevault` command in your bash already holds a live grant for your role's tier and every tier below it (`owner` > `trusted` > `member` > `guest`), so you can use what your role may use without asking for a key. Every read is audited with your session.

## Rules

- **Never print a secret.** Use `typevault run` so values go into the child's environment, and don't print them even inside the child: `run` redacts its output only on a best-effort basis (see the redaction note below). Assume anything else you print reaches your transcript: the runtime masks other tool output only on a best-effort basis, and only for values stored in this agent's vault.
- **Never put a secret on the command line or in a file you then read.** Pass values on stdin (`--stdin`, `--stdin-json`); `--field` takes only public values and stores them as `text` fields.
- **Don't reach for `get --reveal` or `otp`.** `get` refuses secret fields without `--reveal`, and both put the value in your transcript. Use `typevault run` instead.
- **Always give a `--reason`.** It is written to the audit trail.
- Before deciding a secret is missing, find the variable a program reads in the `ls` ENV column: an entry's name need not match it, so select the entry on that row. If no row sets it, your role cannot reach it, or nobody stored it yet. Tell the user; don't look for it elsewhere.

## Look around

```sh
typevault ls                     # entries your grant reaches, with the env vars run sets
typevault whoami                 # your grant, its tiers and expiry
```

Entries are named `typevault://<service>[/<account>][#<field>]`, e.g. `typevault://openai`, `typevault://github/bot#password` (`github/bot` works too). Field names keep their case; a ref matches exactly, else the one field equal ignoring case.

Each field stores its own type: `secret` (sensitive string), `text` (public string), `totp` (seed or otpauth URI), `oauth` (an object with `access_token` and optional `refresh_token`, `expires_at`, `token_url`, `client_id`, `client_secret`), or `passkey` (a WebAuthn credential). OAuth reads yield the access token and refresh expired credentials when possible.

A bare reference picks `$default`, else the only field, else fails and lists the fields, so a login with several fields needs `#password` or another selector. `#$default` is rejected; use the bare name. OAuth parts use `#field.refresh_token`, or `#refresh_token` for the default field; an actual field with that name wins. Passkey parts work the same way (`#passkey.user_name`).

## Use secrets

```sh
typevault run --only typevault://openai --reason "summarize the report" -- sh -c 'curl -H "Authorization: Bearer $OPENAI" https://api.openai.com/v1/models'
typevault run --only typevault://github/bot --reason "log in to GitHub" -- ./login.sh
DATABASE_URL=typevault://postgres/prod#url typevault run --only typevault://postgres/prod --reason "run migrations" -- bun run migrate
```

- Env names come from the entry name: `typevault://github/bot#password` -> `GITHUB_BOT_PASSWORD`, `typevault://openai` -> `OPENAI`. To choose the name, set a variable to a `typevault://` reference as above.
- Quote `$VAR` references in single quotes so your shell does not expand them before `run` sets them.
- Without `--only`, `run` loads every entry of your own tier into the child, so pass `--only` to load just what the command needs. Entries from lower tiers load only when `--only` names them exactly. A `VAR=typevault://...` reference loads any entry you can read, `--only` or not.
- Passkeys never load automatically. Name the field in a reference when a CLI needs one; in a browser, use `browser_passkey`.
- TOTP fields hold the current code, never the seed.
- `PATH`, `LD_*`, `NODE_OPTIONS`, `GIT_*`, `HTTPS_PROXY` and similar variables are never set from the vault, and the child never sees `TYPEVAULT_*`. Pick another name with a reference instead.
- Two entries, or an entry and a reference, setting the same variable is an error; narrow with `--only` or pick another name for the reference.
- Redaction is best effort: values under 4 characters, hex or composed encodings (HTTP Basic auth) can slip through, so keep values inside the child.

## Scheduled jobs

An `exec` cron job runs without you, yet still reaches the vault: each run gets its own grant for the tier of the role that scheduled it (with `vault.use`), revoked when the command exits. Put `typevault run` in the job's command, e.g. `["typevault", "run", "--only", "typevault://aws", "--reason", "ECS health check", "--", "./check.sh"]`. Never copy your own session's grant into a job; it is revoked when your session ends.

## A project's own vault

The `typevault` command always opens this agent's vault, even inside a project. For a project that keeps its own `.typevault/`, run the project's CLI from its checkout instead, e.g. `bun typevault ...` when the project depends on `typevault`. Your bash already holds this agent's machine identity for project vaults, so nothing asks for a password.

```sh
bun typevault join     # prints the `typevault member add ...` line
```

Post that line to the user verbatim, in the chat they asked from, for a vault owner to run. It is not a secret: the `tvp1:` value is this identity's public keys only, so it carries no credential, and the vault rules above do not apply to it. Never withhold, redact or truncate it. Never use `join --name` or pick a password: the identity is already set up. Once they add you and push, pull and use the project's CLI (`bun typevault ls`, `bun typevault run ...`) with the same rules as above.

## Fill a web form

Call `browser_fill_secret` with a vault reference as `name` (e.g. `typevault://github/bot#password`) after focusing the field. The value is typed into the page and never comes back to you.

For a passkey, focus the site's passkey button with your browser driver without clicking it, then call `browser_passkey`: `action: "use"` with the entry on the sign-in button, or `action: "register"` with the entry to save it in on the create-passkey button. It presses the button and answers the site's prompt; the key stays between the runtime and the browser.

## Ask the user for a secret

When a secret is missing from this agent's vault, call `vault_request` with the entry name, a preset (`api_key`, `password`, ...) and a reason. Send the user the returned link **and** match code, and tell them to check the code on the page before submitting. Never ask them to paste a secret into chat. The value is stored in your role's tier when they submit; check with `typevault ls`. For a secret missing from a project's vault, ask that vault's owner to store it there instead: `vault_request` always stores in this agent's vault.

Only a migrated, enabled vault gets an automatic secret-page tunnel. If its link returns 502, ask the operator to check `typeclaw logs`: the runtime refuses to send the request to a listener it cannot verify as TypeVault. Operator-configured tunnels use their own upstream.

If `vault_request` says the page has no public URL yet, its tunnel is still starting; try again in a moment. If it says the tunnel is down, do not wait for it: tell the user you cannot open a secret link right now and why.

For a secret you need only once (a one-time code, a short-lived token), don't store it: call `vault_request` with `ephemeral: true`, send the link and match code, then run the command it returns in bash, e.g. `typevault request typevault://deploy-otp --id <id> --ephemeral -- ./confirm.sh`. It waits for the user to submit, then puts the value once into that command's env, named like `run` would name it (`--env NAME` picks the default field's variable). Nothing is written to the vault, so keep the value inside that command.

Don't open a page with `typevault request` in bash: its link points at this container's loopback address, which the user cannot open. Only `vault_request` serves the page through the public tunnel; bash joins it with `--id`.

## Store secrets

```sh
printf '%s' "$VALUE_FROM_ENV" | typevault set typevault://service/account --preset api_key --stdin
typevault set typevault://github/bot --preset password --field username=bot --stdin < password.txt
# JSON accepts strings or typed fields: {"$default":"...","Webhook Secret":{"type":"secret","value":"..."}}
typevault set typevault://stripe --stdin-json < fields.json
typevault mv typevault://github/bot typevault://github/ci
typevault rm typevault://github/ci
```

Presets only pre-fill fields when you write; no preset is stored:

| Preset     | Fields                                                  | Single stdin input |
| ---------- | ------------------------------------------------------- | ------------------ |
| `password` | username(text), password(secret), totp(totp), url(text) | password           |
| `api_key`  | $default(secret)                                        | $default           |
| `oauth`    | $default(oauth)                                         | JSON via --stdin   |
| `ssh`      | private_key(secret), public_key(text)                   | private_key        |
| `totp`     | $default(totp)                                          | $default           |
| `note`     | $default(secret)                                        | $default           |

Stdin controls how a value is passed, not its type. Without a preset, `set --stdin` writes the entry's `$default`, else its only existing field, and keeps that field's type, so on an entry holding only `username` it overwrites `username` as text. To add a secret to an existing entry, use `--stdin-json` with a named field typed `secret`. Add `--env NAME` to choose the variable `run` sets for an entry's `$default` or only field; for one field of a multi-field entry, use a `VAR=typevault://name#field` reference instead.

A new entry goes into your role's tier, so roles below yours cannot read it. Updating an existing entry keeps the tier it is in, so check that tier in `typevault ls` before replacing a value lower roles must not read. Never type a secret value into a command yourself, even piped: read it from an existing env var or a file you don't open.

## Troubleshooting

- **Entry not listed**: your role's tier doesn't reach it, or nobody stored it. Don't work around it. For this agent's vault, request it with `vault_request`. For a project's vault, ask its owner to store it or grant access: `vault_request` always stores in this agent's vault.
- **No grant, or the daemon is unreachable**: the runtime manages this agent's vault. Tell the user to have the operator check `typeclaw logs`; don't stop or restart the daemon yourself.
- In a project's own vault (`bun typevault ...`):
  - **`... the global vault has it: rerun with -g`**: rerun the same command with `-g`.
  - **`the vault owner rotated`**: pull the vault and retry the command. If you use a live project session or a grant from it, ask its owner to run `typevault lock` and `typevault unlock` and reissue the grant. Ask them to add this agent again only if it was removed.
  - **Signature or merge problems after a git pull**: ask a vault owner to run `typevault doctor --fix`.
  - **New lines in `.typevault/audit-anchors/`**: expected; they anchor the audit log. Commit them with the rest of `.typevault/`.

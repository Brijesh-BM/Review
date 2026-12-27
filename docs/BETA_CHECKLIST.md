# Beta checklist

For a small, invite-only beta on one rented server with Docker (option A in [HOSTING.md](HOSTING.md)). Work through it from top to bottom. Commands run in the Revive folder on the server.

## 1. Before you start

- [ ] The version you launch includes the fixes from `fix/audit-bugs`, and `npm test` passes.
- [ ] The home page shows a real before/after clip that you have the right to publish (`scripts/make-demo-clip.js`), or still says that its scene is an illustration.
- [ ] You have read the [Terms](../public/terms.html) and [Privacy policy](../public/privacy.html) as the person responsible for them. They describe how the software works; they are not legal advice.
- [ ] You know who to invite, and roughly how much each person will upload.

## 2. Server

- [ ] A Linux server with 2+ CPUs, 4 GB of memory and **enough disk**. Allow the quota per person times the number of people, plus as much again for renders in progress, plus room for one backup.
- [ ] Docker is installed, and the domain's DNS `A` record points to the server.
- [ ] The firewall allows only 22 (SSH), 80 and 443. Port 4000 stays closed: it is reachable only through Caddy.
- [ ] SSH uses keys, not passwords, and automatic security updates are on.
- [ ] The code is a git checkout, so that an earlier version can be fetched: `git clone … revive && cd revive`.

## 3. Settings

Create `.env` in the Revive folder. It holds no passwords, and git ignores it. Updates do not touch it.

```bash
DOMAIN=video.example.com
REVIVE_VERSION=beta-1        # a new name for every version you install
STRICT_PRIVACY=1             # admins cannot open other people's files in Revive
BLOCK_PRIVATE_WORKERS=1      # GPU workers must have a public address
RETENTION_DAYS=30            # delete files after 30 days
QUOTA_GB_PER_USER=50         # storage per person
CONTACT_EMAIL=you@example.com
```

| Setting | Why |
|---|---|
| `ALLOW_SIGNUP` | **Leave it out.** Off is the default: only an admin can create accounts |
| `STRICT_PRIVACY` | The FAQ, Privacy page and Users page change their wording to match |
| `BLOCK_PRIVATE_WORKERS` | Leave it out only if your GPU worker is on the same private network |
| `RETENTION_DAYS` | Shown in the FAQ, Terms and Privacy page. **It also applies to files already on the server:** turning it on deletes everything older within the hour |
| `QUOTA_GB_PER_USER` | A 2-hour film restored to 4K is about 20–60 GB. New uploads are refused when it is full; renders are not |
| `CONTACT_EMAIL` | Public: shown on every page |

- [ ] `docker compose config` shows the values you expect.

## 4. First start

```bash
docker compose build
docker compose up -d
docker compose logs revive      # one-time setup code
```

- [ ] Open `https://<domain>`, enter the setup code and create the admin account with a long, unique password.
- [ ] **GPU workers:** add yours by its `https://` address **with its fingerprint**. The Privacy page promises encryption, so never add an `http://` worker.
- [ ] The Privacy page says GPU computers are rented from cloud providers. Change that sentence if yours is your own.
- [ ] `https://<domain>/robots.txt` names your sitemap. Share the link in a chat and check that a title and picture appear.

### Try it as a guest

Create a normal user for yourself and sign in with it in a private window:

- [ ] Upload a 20-second video, render a test clip and download it.
- [ ] Do the same with a photo.
- [ ] As admin, check that you do **not** see that user's files.
- [ ] As that user, choose **Delete account**, and check that signing in no longer works.

## 5. Inviting people

1. **Users → Add a user**, with a temporary password.
2. Send the username and the password by two different routes, for example email and phone.
3. Ask them to change the password from the menu under their name.

Tell them this is a beta, how long files are kept, and to keep their originals.

**Removing someone:** *Remove* on the Users page signs them out but leaves their files on the server. With `STRICT_PRIVACY` on, nobody can open or delete those files in Revive afterwards; they go when `RETENTION_DAYS` runs out. To erase everything at once, ask the person to use **Delete account**.

## 6. Backups

Everything Revive needs is in one Docker volume: accounts, the sign-in key, GPU worker tokens, uploads and results. Docker puts the folder's name in front of it; find yours with `docker volume ls`. The commands below use `revive_revive-data`.

**A backup contains private films, password hashes and worker tokens.** Encrypt it, and limit who can read it.

### Make one

Stopping Revive first keeps the files consistent. Renders continue from their last finished segment afterwards.

```bash
mkdir -p backups && chmod 700 backups
. ./.env
docker compose stop revive
docker run --rm --user 0 -v revive_revive-data:/data:ro -v "$PWD/backups:/backup" --entrypoint tar \
  revive:$REVIVE_VERSION czf /backup/revive-$(date +%F-%H%M).tgz --exclude=./previews -C /data .
docker compose start revive
```

- [ ] Make one before every update, and at least once a week.
- [ ] Copy it off the server. A backup on the same disk does not survive losing the server.
- [ ] Also keep a copy of `.env`.
- [ ] Delete backups older than your `RETENTION_DAYS`, so deleted files do not live on in them.

### Test a restore

Do this **before inviting anyone**, and then every month. It uses a separate volume and does not touch the live site.

```bash
. ./.env
B=backups/revive-2027-01-01-0300.tgz        # the backup to test
docker volume create revive-restore-test
docker run --rm --user 0 -v revive-restore-test:/data -v "$PWD:/b:ro" --entrypoint tar \
  revive:$REVIVE_VERSION xzpf /b/$B -C /data
docker run -d --name revive-restore-test -p 127.0.0.1:4100:4000 -v revive-restore-test:/data \
  -e STRICT_PRIVACY=1 revive:$REVIVE_VERSION
```

From your own computer, run `ssh -L 4100:127.0.0.1:4100 <server>` and open `http://localhost:4100`:

- [ ] You can sign in with an existing account.
- [ ] Its videos, photos and results are there, and one downloads and plays.

Then remove the test copy:

```bash
docker rm -f revive-restore-test && docker volume rm revive-restore-test
```

| Date | Backup | Restored and checked by | Result |
|---|---|---|---|
| | | | |

### Restore for real

This **replaces** what is on the site now. If anything there still works, make a backup of it first.

```bash
. ./.env
docker compose down
docker volume rm revive_revive-data
docker volume create revive_revive-data
docker run --rm --user 0 -v revive_revive-data:/data -v "$PWD:/b:ro" --entrypoint tar \
  revive:$REVIVE_VERSION xzpf /b/$B -C /data
docker compose up -d
```

Docker may warn that the volume was not created by Compose; that is expected. A restore also brings back accounts and files that people deleted after the backup was made: delete those again.

## 7. Updates

1. Read what changed, and pick a quiet moment: check that no render is close to finishing.
2. Make a backup (section 6).
3. Note the version you have now: `git rev-parse --short HEAD` and `REVIVE_VERSION` in `.env`.
4. Install the new one:
   ```bash
   git fetch && git checkout <new tag or commit>
   nano .env                      # REVIVE_VERSION=beta-2
   docker compose build
   docker compose up -d
   ```
5. Check it: sign in, open an old result, render a test clip, and look at `docker compose logs revive`.

Do not delete the previous image (`docker images revive`), and do not run `docker image prune -a`: you need it to go back.

## 8. Going back to the previous version

People stay signed in, and their files stay.

```bash
git checkout <previous tag or commit>
nano .env                        # REVIVE_VERSION=beta-1
docker compose up -d --no-build
```

- Use `--no-build`: it starts the exact image that worked before. A rebuild would download newer parts.
- If the older version cannot read data written by the newer one, restore the backup you made before the update. Anything added since then is lost, so tell people.

## 9. While the beta runs

- [ ] **Every few days:** free disk space (`df -h`), and errors in `docker compose logs --since 72h revive`.
- [ ] **Every week:** make a backup and copy it off the server.
- [ ] **Every month:** test a restore, update the server's packages, and run `docker compose pull caddy && docker compose up -d`.
- [ ] Shut down rented GPU machines that nobody is using.
- [ ] An outside monitor checks `https://<domain>/healthz`.

**If an account or token may have leaked:** reset that user's password (this signs them out everywhere), and give the GPU worker a new token. To sign everyone out, delete `session.key`:

```bash
docker compose exec revive rm /data/session.key && docker compose restart revive
```

## What has been tested

On 26 December 2026, with Docker 29 on a Windows PC: an update, going back, a backup, deleting the volume and restoring it. Sign-ins, an open session and a photo survived each step, and the restored files were identical. Caddy was tested on `localhost` with its own certificate.

**Not tested:** a real server with a real domain and a Let's Encrypt certificate, and backups of many gigabytes.

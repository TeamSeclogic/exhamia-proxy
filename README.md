# Pretius ORDS Cloudflare Worker: Custom Domains for Autonomous Database

**Version 26.2.1** · by [Matt Mulvaney](https://www.linkedin.com/in/matt-mulvaney-541a659), Pretius

Put your **Oracle Autonomous Database** (ORDS, APEX, REST APIs) behind **your own web address**, for free, using a Cloudflare Worker.

**Before:** `https://abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com/ords/`

**After:** `https://apex.yourdomain.com/ords/`

Your users only ever see your domain. Logins, APEX pages, and REST APIs all work through it.

## Contents

- **Start here:** [What this is (and isn't)](#what-this-is-and-isnt) · [Is it suitable for production?](#is-it-suitable-for-production) · [Three ways to set it up](#three-ways-to-set-it-up)
- **Set it up:** [Option A: Deploy button](#option-a-deploy-to-cloudflare-button) · [Option B: Step by step](#option-b-step-by-step) · [Option C: Several Workers](#option-c-several-workers-one-per-app-or-database) · [Your domain isn't on Cloudflare yet?](#your-domain-isnt-on-cloudflare-yet)
- **Settings:** [Where the bare address goes](#where-the-bare-address-goes) · [Short addresses](#short-addresses-login-help) · [Hiding admin tools](#hiding-admin-tools) · [Serving only some apps](#serving-only-some-apps) · [Making the proxy the only way in](#making-the-proxy-the-only-way-in) · [Oracle's APEX CDN](#saving-requests-oracles-apex-cdn) · [When the database is down](#when-the-database-is-down) · [Notifications](#getting-a-notification) · [Maintenance mode](#maintenance-mode) · [Analytics](#analytics-optional)
- **Running it:** [Changing things later](#changing-things-later) · [Checking your usage](#checking-your-usage) · [Removing a Worker](#removing-a-worker) · [Troubleshooting](#troubleshooting)
- **Reference:** [Known issues](#known-issues) · [Security notes](#security-notes) · [How it works](#how-it-works-for-the-curious) · [For contributors](#for-contributors) · [Licence](#licence)

## What this is (and isn't)

![How it works: a visitor's browser talks to your domain; a Cloudflare Worker passes each request to the ORDS built into your Autonomous Database and fixes the response on the way back, so visitors stay on your domain. APEX's own files can come straight from Oracle's CDN.](docs/how-it-works.svg)

It's a **small program that runs on Cloudflare's network**, between your visitors and the ORDS that's already built into your Autonomous Database. Each request arrives at your domain, the Worker passes it to your database, and on the way back it fixes everything that would otherwise point visitors at the Oracle address: redirects, links inside pages, and the security checks ORDS makes on sign-in forms. It also makes sure login cookies belong to your domain.

There's **nothing to install or run**. No server, no virtual machine, nothing to patch. Your database and its ORDS stay exactly as Oracle manages them.

It's a middle ground between doing nothing and building your own infrastructure. Here's how it compares with the other common ways to put a custom domain on Autonomous Database:

| | **This Worker** | **OCI load balancer** | **Your own ORDS** | **nginx / Apache proxy** |
|---|---|---|---|---|
| What it is | A few hundred lines of code on Cloudflare | Oracle's managed load balancer in front of the database | ORDS installed on your own server, connected to the database | A web server you run, forwarding to the database |
| Servers to run | None | None (but needs a private network setup) | A VM you install, patch and monitor | A VM you install, patch and monitor |
| Cost | Free (Cloudflare's free plan) | Paid, monthly | VM costs | VM costs |
| Setup | Minutes | Hours: networking, certificates, private endpoint | Hours to days | Hours, plus hand-tuning for APEX |
| HTTPS certificate | ✅ Automatic: Cloudflare issues and renews it. No Let's Encrypt or certbot | ❌ You get one (e.g. Let's Encrypt), upload it, and replace it before it expires | ❌ You get one and renew it, e.g. with certbot | ❌ You get one and renew it, e.g. with certbot |
| APEX static files after Oracle patches APEX | ✅ Automatic: the Worker reads the APEX version from each page, checks Oracle's CDN has it, and only then points browsers there ([`USE_ORACLE_CDN`](#saving-requests-oracles-apex-cdn)). Otherwise it serves them through the proxy | ⚠️ Served by the database as usual. Using the CDN means setting APEX's image prefix yourself | ❌ Your ORDS needs the matching `/i/` files. When Oracle patches APEX on the database, you copy in the new ones or use the CDN | ⚠️ Served by the database as usual. Using the CDN means setting APEX's image prefix or adding rewrite rules yourself |
| Built for ORDS / APEX | ✅ Handles APEX's links, redirects, cookies and sign-in checks for you | ✅ Database knows its real address | ✅ Full control | ❌ You write the rewrite rules yourself |
| Database knows your domain | ❌ (see [Known issue 1](#known-issues)) | ✅ | ✅ | ❌ |

So it's a **reverse proxy**, like nginx would be, but without a server, and with the ORDS and APEX quirks already handled. The trade-off is that the database itself still thinks it lives at the Oracle address. Most things work regardless, and the [Known issues](#known-issues) section lists what doesn't.

## Is it suitable for production?

**Yes, for most APEX apps and REST APIs, once you've done the checklist below.** It's small, has no servers to fail, runs on Cloudflare's global network, and comes with an automated test suite and a live check against your own database. But be clear about what you're taking on:

**A good fit:**
- public-facing or internal APEX apps and ORDS REST APIs
- small to medium traffic (see the plan limits below)
- teams that want a custom domain without running or paying for infrastructure

**Think twice if:**
- **you need a vendor SLA or support contract.** This is open-source software with no warranty (see [Licence](#licence)), and a Worker in front of Autonomous Database isn't an Oracle-supported setup. If you raise a problem with Oracle Support, reproduce it on the `oraclecloudapps.com` address first.
- **your apps rely on the database knowing your domain**, e.g. emails or stored links built from `HTTP_HOST`, or on seeing visitors' real IP addresses. See [Known issues](#known-issues) 1 to 3.
- **users upload very large files.** Cloudflare's Free and Pro plans accept requests up to 100 MB.
- **you need everything to stay inside Oracle Cloud** for compliance reasons. All traffic passes through Cloudflare, which decrypts it to do its job (as any proxy must).

### Before you go live

1. **Use the paid Workers plan ($5/month).** The free plan caps you at 100,000 requests a day, after which visitors get an error page until midnight UTC, and it allows only 10 ms of processing per request. Rewriting a very large page can go over that and fail. The paid plan gives 10 million requests a month and far more processing time.
2. **Switch on [`BLOCK_PATHS`](#hiding-admin-tools)** so App Builder and your database's sign-in pages aren't on your public domain.
3. **Test your own apps through the Worker**: sign-in, file uploads and downloads, reports, emails, and anything that builds its own links. Start on your own computer (`npx wrangler dev`, see [Step 7](#step-7-try-it-on-your-own-computer-optional-but-recommended)), then again on your domain once it's deployed.
4. **Run the [live check](#checking-your-deployment)** against your domain. Nothing should say `FAIL`, and every admin page should say `hidden`.
5. **Keep APEX's own security switched on.** The Worker isn't a firewall, and your database stays reachable at its Oracle address. Read the [Security notes](#security-notes).
6. **Add a rate limiting rule and switch off the `workers.dev` address** (see [Security notes](#security-notes)), so nobody can flood the Worker or go around your rules.
7. **Consider Cloudflare's extras** (WAF rules, rate limiting, Cloudflare Access for internal apps) if you're on a plan that has them.

### Keeping it healthy

- **After every APEX upgrade,** run the live check again. A new APEX version could write links in a way the Worker doesn't recognise yet; the check spots any that slip through to `oraclecloudapps.com`.
- **Watch the logs** now and then (`npm run tail`, or **Workers & Pages → your Worker → Logs** in the dashboard) for errors and blocked requests.
- **Keep your copy up to date** with this repository to get fixes.
- **Have a fallback:** if the Worker ever has a problem, your apps still work on the `oraclecloudapps.com` address while you fix it.

---

## Three ways to set it up

| | **Option A: Deploy button** | **Option B: Step by step** | **Option C: Several Workers** |
|---|---|---|---|
| What you get | One address for one database | One address for one database | Several addresses, e.g. one per app or database |
| Best for | Getting live in a few minutes | Testing on your own computer first, more control | Running more than one site from one project |
| You need | A Cloudflare account and a GitHub (or GitLab) account | A Cloudflare account and Node.js | Same as Option B |
| Go to | [Option A](#option-a-deploy-to-cloudflare-button) | [Option B](#option-b-step-by-step) | [Option C](#option-c-several-workers-one-per-app-or-database) |

**Not sure? Pick Option B.** You can move to Option C later without starting again.

Whichever you pick, first find your database's ORDS address: see [Step 4](#step-4-find-your-databases-ords-address).

---

## Option A: Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/pretius/pretius-ords-cf-proxy)

1. **Find your database's ORDS hostname** ([Step 4](#step-4-find-your-databases-ords-address)), e.g. `abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com`.
2. **Click the button above** and sign in to Cloudflare.
3. On the setup page:
   - pick a name for **your copy of this project** on GitHub/GitLab (Cloudflare creates it in your account);
   - pick a **Worker name**; it becomes part of your address: `https://<worker-name>.<your-subdomain>.workers.dev`;
   - **`ORIGIN_HOST`**: paste your hostname from step 1 (**required**);
   - **`ROOT_REDIRECT`**: where visitors go when they open just your address. Leave `/ords/` for now, or enter your app's address, e.g. `/ords/r/myworkspace/myapp/home` (see [Where the bare address goes](#where-the-bare-address-goes));
   - the other settings can stay as they are. Each has a short explanation. If you want to hide admin tools or add analytics now, the explanations next to **`BLOCK_PATHS`** and **`ANALYTICS`** give you the exact text to paste.
4. Click **Deploy** and wait for it to finish. Then open your Worker's address. 🎉 **You're live.**
5. **Save your settings in your copy, too.** In your copy of the project on GitHub/GitLab, open **`wrangler.jsonc`**, click the pencil ✏️, change `"ORIGIN_HOST": ""` to `"ORIGIN_HOST": "<your hostname>"` (and `ROOT_REDIRECT`, if you changed it), then click **Commit changes**. Cloudflare redeploys from that file after every commit, so without this a later change could reset them ("This site isn't set up yet"). Do the same for any other setting you changed on the setup page.
6. **Add your own domain (optional, done by hand).** The button can't set this up for you, so add it once the Worker is live:
   1. Make sure your domain is in Cloudflare and **Active**. If it isn't, see [Your domain isn't on Cloudflare yet?](#your-domain-isnt-on-cloudflare-yet): either move its DNS to Cloudflare, or use Custom Hostnames there instead of the steps below.
   2. In the [Cloudflare dashboard](https://dash.cloudflare.com/) go to **Workers & Pages → your Worker → Settings → Domains & Routes**.
   3. Click **Add → Custom domain**, type the address you want (e.g. `apex.yourdomain.com`), and click **Add domain**.
   4. Wait a minute or two for Cloudflare to create the certificate, then open `https://apex.yourdomain.com/`.

   You don't need to tell the Worker your domain; it works it out from each request.

> **Your copy is public if you chose a public repository.** That means anyone can see your `oraclecloudapps.com` hostname in it. That's not a password and doesn't let anyone in, but if you'd rather keep it to yourself, make your copy **private** (on GitHub: **Settings → Danger Zone → Change visibility**).

**Changing settings later:** your copy of this project is in your GitHub/GitLab account. Edit **`wrangler.jsonc`** there (GitHub's web editor is fine: open the file, click the pencil ✏️, then **Commit changes**). Cloudflare rebuilds and redeploys it after each commit. The settings are explained in [Where the bare address goes](#where-the-bare-address-goes), [Hiding admin tools](#hiding-admin-tools) and [Analytics](#analytics-optional).

---

## Option B: Step by step

Ten short steps. You test on your own computer first (Step 7), then put it on the internet (Step 9). Step 10, your own domain, is optional.

### What you need

| You need | Why | Cost |
|---|---|---|
| An **Oracle Autonomous Database** with APEX/ORDS | This is what you're putting behind your domain | You already have it |
| A **Cloudflare account** | Runs the Worker | Free: [sign up here](https://dash.cloudflare.com/sign-up) |
| **Node.js** (the "LTS" version) | Lets you run the setup commands | Free: [download here](https://nodejs.org/) |
| A **domain name added to Cloudflare** *(optional)* | Only if you want `apex.yourdomain.com`. Without one you get a free `something.workers.dev` address. It can be registered anywhere ([how](#your-domain-isnt-on-cloudflare-yet)) | Whatever your domain costs |

> **Not sure if Node.js is installed?** Open a terminal (see below) and type `node --version`. You need **v22.23.4** or later in the 22 line, **v24.22.1** or later in the 24 line, or **v26.12.1** or later: older ones have security problems fixed in October 2026. If you see an older version or an error, install the current LTS from the link above, then **close and reopen** your terminal.

#### How to open a terminal

- **Windows:** press the Windows key, type `PowerShell`, press Enter.
- **Mac:** press `Cmd + Space`, type `Terminal`, press Enter.

You'll type (or paste) commands into this window and press **Enter** after each one.

---

### Step 1: Download this project

**Easiest (no Git needed):**

1. On this GitHub page, click the green **Code** button, then **Download ZIP**.
2. Unzip it somewhere easy to find, e.g. your `Documents` folder.

**If you use Git:**

```
git clone https://github.com/pretius/pretius-ords-cf-proxy.git
```

### Step 2: Open the project folder in your terminal

Type `cd ` (with a space after it), then **drag the unzipped folder onto the terminal window**. The folder's path appears. Press **Enter**.

To check you're in the right place, type:

- Windows: `dir`
- Mac: `ls`

You should see `README.md`, `package.json`, `wrangler.jsonc` and a `src` folder. If you don't, you're in the wrong folder; try again.

> **Every command from here on must be run in this folder.**

### Step 3: Install the tools

```
npm install
```

This takes a minute and downloads Cloudflare's `wrangler` tool into the project. Warnings are normal; only worry if it ends with `ERR!`.

### Step 4: Find your database's ORDS address

1. Log in to the **Oracle Cloud console**.
2. Go to **Oracle Database → Autonomous Database** and click your database.
3. Open the **Tool configuration** tab (on older consoles: **Database actions** → **View all database actions**).
4. Copy the **Oracle APEX** or **ORDS** public URL. It looks like:

   ```
   https://abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com/ords/apex
   ```

5. Keep **only the hostname**: the part between `https://` and the next `/`:

   ```
   abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com
   ```

### Step 5: Put your address into `wrangler.jsonc`

1. Open **`wrangler.jsonc`** in any text editor (Notepad, TextEdit, VS Code…) and find this line:

   ```jsonc
   "ORIGIN_HOST": "",
   ```

2. Put your hostname from Step 4 between the quotes, and save:

   ```jsonc
   "ORIGIN_HOST": "abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com",
   ```

✅ Correct: `"ORIGIN_HOST": "abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com",`

✅ Also fine: `"ORIGIN_HOST": "https://abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com/ords/",` (the Worker keeps just the hostname)

❌ Wrong: your own domain, e.g. `"ORIGIN_HOST": "apex.yourdomain.com",`. It must be the Oracle address.

❌ Wrong: missing quotes or the comma at the end. Wrangler will complain that the file can't be read.

> **Publishing your own copy of this project?** If you put it on GitHub publicly, anyone can see your hostname in `wrangler.jsonc`. To keep it to yourself, see [Keeping your address out of a public repository](#keeping-your-address-out-of-a-public-repository).

> **Optional:** you can change `"name": "pretius-ords-cf-proxy"` in `wrangler.jsonc` to something of your own. It becomes part of your free `workers.dev` address. Use lowercase letters, numbers and dashes only.

### Step 6: Choose where your bare address goes (optional, but recommended)

`ROOT_REDIRECT` decides where visitors are sent when they open just your address, with nothing after it (e.g. `https://apex.yourdomain.com/`). It starts as `/ords/`, the ORDS landing page. Most people want their app instead:

1. Open your app the usual way, on your `oraclecloudapps.com` address (e.g. **Run Application** in App Builder), and look at the address bar:

   ```
   https://abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com/ords/r/myworkspace/myapp/home?session=1234567890
   ```

2. Keep **only the part from `/ords/`** up to the page name, without `?session=…`:

   ```
   /ords/r/myworkspace/myapp/home
   ```

3. In **`wrangler.jsonc`**, find `"ROOT_REDIRECT": "/ords/",`, put your path between the quotes, and save:

   ```jsonc
   "ROOT_REDIRECT": "/ords/r/myworkspace/myapp/home",
   ```

✅ Correct: `"ROOT_REDIRECT": "/ords/r/myworkspace/myapp/home",`

❌ Wrong: the whole address, e.g. `"ROOT_REDIRECT": "https://abc123-mydb…oraclecloudapps.com/ords/r/…",`. Visitors would be sent to the Oracle address.

❌ Wrong: keeping `?session=…`. That's your own session ID, so it shouldn't be in a link for everyone.

Skipping this is fine for now, but change it before you [hide admin tools](#hiding-admin-tools): hiding them also hides the ORDS landing page, so `/ords/` would show "Not found". For the other choices (another website, or no redirect), see [Where the bare address goes](#where-the-bare-address-goes).

### Step 7: Try it on your own computer (optional, but recommended)

```
npx wrangler dev
```

When you see `Ready on http://127.0.0.1:8799`, open this in your browser:

```
http://localhost:8799/
```

Then open one of your APEX apps through it, e.g. `http://localhost:8799/ords/r/<workspace>/<app>/`, and sign in. **The address bar should still say `localhost:8799`.** Opening just `http://localhost:8799/` should take you to the page you chose in Step 6.

> **Recommended next:** once this works, hide App Builder and the other admin tools from your public domain. See [Hiding admin tools](#hiding-admin-tools).

When you're done, go back to the terminal and press **Ctrl + C** to stop it.

### Step 8: Log in to Cloudflare

```
npx wrangler login
```

A browser window opens. Log in to Cloudflare and click **Allow**. Then return to the terminal.

### Step 9: Put it on the internet

```
npm run deploy
```

> **First time using Workers?** Wrangler may ask you to pick a `workers.dev` subdomain. Choose any name you like.

At the end you'll see an address like:

```
https://pretius-ords-cf-proxy.your-name.workers.dev
```

Open your address in your browser. 🎉 **You're live.** If you're happy with a `workers.dev` address, you're finished.

> **Seeing "This site isn't set up yet"?** `ORIGIN_HOST` in `wrangler.jsonc` is still empty, or not saved. Fix it (Step 5) and run `npm run deploy` again.

Whenever you change `wrangler.jsonc` later, run `npm run deploy` again to put the change live.

### Step 10: Use your own domain (optional)

**First, your domain must be in Cloudflare.** In the [Cloudflare dashboard](https://dash.cloudflare.com/), your domain (e.g. `yourdomain.com`) should appear in the list with status **Active**. If it doesn't, see [Your domain isn't on Cloudflare yet?](#your-domain-isnt-on-cloudflare-yet): you can either move its DNS to Cloudflare, or keep it where it is and use Custom Hostnames, which replaces the steps below. Your domain can stay registered where you bought it.

Then:

1. Open **`wrangler.jsonc`** again and find this line:

   ```jsonc
   // "routes": [{ "pattern": "ords.example.com", "custom_domain": true }],
   ```

2. **Delete the `//` at the start** and change `ords.example.com` to the address you want:

   ```jsonc
   "routes": [{ "pattern": "apex.yourdomain.com", "custom_domain": true }],
   ```

   Use just the hostname: no `https://`, no `/` at the end. It can be any subdomain you like (`apex.`, `ords.`, `db.` …).

3. Save the file and deploy again:

   ```
   npm run deploy
   ```

Cloudflare creates the DNS record and the HTTPS certificate for you. Wait a minute or two, then open `https://apex.yourdomain.com/`.

**You don't have to tell the code your domain name.** It works out the address from each request automatically.

---

## Option C: Several Workers (one per app or database)

Use this when you want **more than one address**, each with its own database or settings. For example:

| Address | Shows | Database |
|---|---|---|
| `apex.example.com` | your main app | database 1 |
| `dashboard.example.com` | a dashboard app | database 1 |
| `reports.example.com` | a reports app | database 2 |

> **Do [Option B](#option-b-step-by-step) first** and get one Worker working. Option C builds on it.

### The idea in 30 seconds

- **One project, one copy of the code.** Only the settings differ.
- Each extra Worker is called an **environment** and has a short name you choose, like `dashboard-app`.
- In `wrangler.jsonc`, each environment gets its own block with its own **address** (`routes`) and **settings**, including its own **database address** (`ORIGIN_HOST`).
- To act on one environment, add **`--env <name>`** to a command. Leave it off and the command acts on the main Worker.

| Environment | Deploy with | Worker name in Cloudflare |
|---|---|---|
| *(main, no name)* | `npx wrangler deploy` | `pretius-ords-cf-proxy` |
| `dashboard-app` | `npx wrangler deploy --env dashboard-app` | `pretius-ords-cf-proxy-dashboard-app` |
| `reports-app` | `npx wrangler deploy --env reports-app` | `pretius-ords-cf-proxy-reports-app` |

### C1: Copy the example settings

1. Make a backup of your **`wrangler.jsonc`** if you've changed it.
2. Open **`wrangler.multi-example.jsonc`**, copy everything in it, and paste it over the contents of **`wrangler.jsonc`**. Save.

### C2: Change the examples to your own

In `wrangler.jsonc`, for the main Worker and for each environment:

- set `ORIGIN_HOST` to that Worker's database hostname (see [Step 4](#step-4-find-your-databases-ords-address)). Two Workers can use the same database;
- set `routes` to that Worker's address (e.g. `dashboard.yourdomain.com`);
- set `ROOT_REDIRECT` to that Worker's home page;
- change the other settings if you want to.

You can rename, add or remove environments. The name in quotes inside `"env": { … }` is what you type after `--env`.

### C3: Testing on your own computer (optional)

Add `--env <name>` to try one environment locally, at `http://localhost:8799`:

```
npx wrangler dev --env dashboard-app
```

### C4: Deploy each one

```
npx wrangler deploy
npx wrangler deploy --env dashboard-app
npx wrangler deploy --env reports-app
```

From then on, after changing `wrangler.jsonc`, you only need the line for the Worker you changed.

### Everyday commands

```
npx wrangler dev --env dashboard-app        (try it locally, at http://localhost:8799)
npx wrangler deploy --env dashboard-app     (put your changes live)
npx wrangler tail --env dashboard-app       (watch live logs)
npm run undeploy -- --env dashboard-app     (remove that Worker from Cloudflare)
```

### Two rules that catch people out

1. **Every environment must list all eight settings.** `ORIGIN_HOST`, `ROOT_REDIRECT`, `REWRITE_PAGE_LINKS`, `USE_ORACLE_CDN`, `ERROR_PAGE`, `BLOCK_PATHS`, `ALLOW_PATHS` and `ANALYTICS` are **not** copied from the main Worker's settings. If one is missing, that Worker uses the built-in default. Without `ORIGIN_HOST` it shows "This site isn't set up yet"; without `BLOCK_PATHS` **nothing is blocked**; without `ALLOW_PATHS` **every app is served**. An empty list (`[]`) is fine; it just has to be there. If you use [`ORIGIN_SECRET`](#making-the-proxy-the-only-way-in), [`ALERT_NTFY`](#getting-a-notification), [`MAINTENANCE`](#maintenance-mode) or [`REDIRECTS`](#short-addresses-login-help), list them in each environment that needs them too.
2. **Every environment must have its own `routes`.** Unlike the settings, `routes` *is* copied, so an environment without one would try to take over your main address. For no custom domain, use `"routes": []` and the free `workers.dev` address instead.

> **Prefer separate files?** You can instead keep one complete settings file per Worker (e.g. `wrangler.reports-app.jsonc`, each with its own `"name"`) and deploy with `npx wrangler deploy -c wrangler.reports-app.jsonc`. Nothing is shared between files, so there's nothing to forget.

---

## Your domain isn't on Cloudflare yet?

You **don't** need to buy or move your domain to Cloudflare. It can stay registered wherever you bought it (GoDaddy, Namecheap, 123-reg, IONOS…), and you keep paying for it there. There are two ways to use it:

| | [Option 1: Custom Hostnames](#option-1-custom-hostnames-recommended) (recommended) | [Option 2: Move the domain's DNS](#option-2-move-the-domains-dns-to-cloudflare) |
|---|---|---|
| **What changes at your DNS provider** | One **CNAME** record per address | The **nameservers**: all DNS for the domain moves to Cloudflare |
| **Your website, email and other records** | Untouched | Managed in Cloudflare from then on (copied over for you; check them) |
| **You also need** | Another domain that's already **Active** in your Cloudflare account (any domain, even a cheap one bought for this) | Nothing else |
| **Cost** | Free for up to 100 addresses, then $0.10 each a month | Free |
| **Addresses** | Subdomains only (`apex.yourdomain.com`, not `yourdomain.com`) | Any |

Option 1 suits a domain you can't or don't want to move: a client's, or one whose IT team will add a record but won't hand over the whole domain.

### Option 1: Custom Hostnames (recommended)

Cloudflare calls this **Custom Hostnames** (part of **[Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/)**). It's not the same as the Worker **Custom domain** used in [Step 10](#step-10-use-your-own-domain-optional). In these steps:

- **`apex.yourdomain.com`** is the address you want. Its DNS stays where it is.
- **`yourcfdomain.com`** is a domain that's already **Active** in your Cloudflare account. If you don't have one, **buy a cheap domain just for this**. Buying it from Cloudflare (**Domain Registration** in the dashboard) makes it Active straight away.

**Set up `yourcfdomain.com` (once):**

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), open **`yourcfdomain.com`** → **SSL/TLS** → **Custom Hostnames**, and turn it on if asked. Cloudflare may ask for a payment method, even though the first 100 addresses are free.
2. Go to **DNS** → **Records** → **Add record** and add:
   - **Type:** `AAAA` · **Name:** `apps` · **IPv6 address:** `100::` · **Proxy status:** Proxied (orange cloud)

   This is a placeholder: nothing runs at that address. It just gives other domains something to point at, and your Worker answers instead.
3. Back in **SSL/TLS** → **Custom Hostnames**, enter `apps.yourcfdomain.com` under **Fallback Origin** and click **Add Fallback Origin**. Wait until it shows **Active**.

**For each address:**

4. In **Custom Hostnames**, click **Add Custom Hostname**, type `apex.yourdomain.com`, leave the other options as they are, and click **Add Custom Hostname**.
5. **At your DNS provider** (where `yourdomain.com`'s DNS is now, e.g. your registrar), add one record, or ask whoever manages it to:
   - **Type:** `CNAME` · **Name/Host:** `apex` · **Target/Destination:** `apps.yourcfdomain.com`

   Cloudflare may also show **TXT** records. These are only needed if you want the certificate issued before the CNAME exists, to avoid a few minutes of downtime when replacing an address that's already in use. For a new address, the CNAME is enough.
6. **Wait** until **Custom Hostnames** shows `apex.yourdomain.com` as **Active**, for both the hostname and the certificate. Usually a few minutes after the CNAME is added.
7. Connect the Worker to the address with a **route** (not a custom domain). In `wrangler.jsonc`, use one of these `routes` lines instead of the one in Step 10, then deploy again. (Used the Deploy button? Edit `wrangler.jsonc` in your copy on GitHub/GitLab and commit: Cloudflare redeploys it.)

   **A route per address.** Works in every case:

   ```jsonc
   "routes": [{ "pattern": "apex.yourdomain.com/*", "zone_name": "yourcfdomain.com" }],
   ```

   Note the `/*` at the end, and `zone_name` instead of `custom_domain`. For each further address, repeat steps 4 to 7 and add it to the list:

   ```jsonc
   "routes": [
     { "pattern": "apex.yourdomain.com/*", "zone_name": "yourcfdomain.com" },
     { "pattern": "apps.anotherdomain.co.uk/*", "zone_name": "yourcfdomain.com" }
   ],
   ```

   **One route for every address (`*/*`).** Sends **everything** arriving on `yourcfdomain.com` to this Worker, so further addresses only need steps 4 to 6. Only use it when **both** are true:
   - `yourcfdomain.com` is used **only** for this. Otherwise your own website and other subdomains there would show ORDS pages too.
   - **Every** address should go to **this** Worker (one database, one set of settings).

   ```jsonc
   "routes": [{ "pattern": "*/*", "zone_name": "yourcfdomain.com" }],
   ```

   The placeholder `apps.yourcfdomain.com` then shows your app too, which is harmless. Need one address on a different Worker ([Option C](#option-c-several-workers-one-per-app-or-database))? Give that Worker a route per address as above: more specific routes win over `*/*`.
8. Open `https://apex.yourdomain.com/`.

**Undoing it:** delete the CNAME at your DNS provider, the custom hostname in Cloudflare and the route. Nothing else changed.

### Option 2: Move the domain's DNS to Cloudflare

Cloudflare **answers DNS for the domain**, so the domain becomes **Active** in your Cloudflare account. You do that by pointing its **nameservers** at Cloudflare. It's free.

**Everything for that domain will be managed in Cloudflare afterwards**, not just `apex.yourdomain.com`. That includes your website, email and any other subdomains. Cloudflare copies your existing records for you, but **check them** (step 3 below) so nothing stops working.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), click **Add a domain** (it may be called **Add a site** or **Onboard a domain**). Type your domain, e.g. `yourdomain.com`, without `www.` or `apex.`.
2. Choose the **Free** plan.
3. **Check the DNS records Cloudflare found.** Compare them with the list at your current DNS provider (usually your registrar's DNS settings page). Make sure these are there:
   - **MX** records, and **TXT** records containing `v=spf1` or `DKIM`/`_domainkey`: these are your **email**. If they're missing, email will stop arriving.
   - **A**/**CNAME** records for your website (`@`, `www`) and any other subdomains you use.
   - Any **TXT** verification records (Google, Microsoft 365 and so on).

   Add anything that's missing with **Add record**.
4. Cloudflare shows you **two nameservers**, e.g. `ada.ns.cloudflare.com` and `bob.ns.cloudflare.com`. Copy them.
5. Sign in where you **bought the domain**, find **Nameservers** (sometimes under "DNS" or "Manage domain"), choose **custom nameservers**, and replace the existing ones with Cloudflare's two. Save.
   - If **DNSSEC** is turned on there, **turn it off first**, or the domain may stop working until it's set up again in Cloudflare.
6. **Wait.** It usually takes from a few minutes to a few hours (occasionally up to 24 hours). Cloudflare emails you, and the domain shows **Active** in the dashboard. Your existing website and email keep working throughout, as long as step 3 was done.
7. Carry on with adding your domain: [Option A, step 6](#option-a-deploy-to-cloudflare-button) or [Option B, Step 10](#step-10-use-your-own-domain-optional).

**Undoing it:** put the old nameservers back at your registrar. Nothing is lost on either side.

---

## Where the bare address goes

When someone visits just your address, with nothing after it (`https://apex.yourdomain.com/`, `https://….workers.dev/`, or `http://localhost:8799/`), you choose where they're sent. Everything under `/ords/` goes to your database (apart from any [admin tools you've hidden](#hiding-admin-tools)).

You pick using `ROOT_REDIRECT` in **`wrangler.jsonc`**:

| You want visitors to… | Set it to |
|---|---|
| **Go straight to your APEX app** | `"ROOT_REDIRECT": "/ords/r/myworkspace/myapp/home",` |
| **Go to a different website** | `"ROOT_REDIRECT": "https://www.example.com",` |
| **Go to the ORDS landing page** (won't work if you've switched on `"/ords/_"` in `BLOCK_PATHS`) | `"ROOT_REDIRECT": "/ords/",` |

> **Tip:** to get your APEX app's address, open the app through the proxy, then copy everything in the address bar from `/ords/` onwards. Leave out anything after `?` (like `?session=…`).

Save, then `npm run deploy` again.

---

## Short addresses (/login, /help…)

**Optional.** Give visitors easy-to-remember addresses like `https://apex.yourdomain.com/login` or `/help` that take them to the right APEX page. You list them in your settings, so they're kept with the rest of your setup and go live with every deploy, with nothing to click in the Cloudflare dashboard.

1. Open **`wrangler.jsonc`** and find `"REDIRECTS"`. Each example line has `//` in front of it, which means it's switched off.
2. Delete the `//` from the lines you want, and change them to your own. Each line is `"short address": "where it goes",`:

   ```jsonc
   "REDIRECTS": {
     "/login":   "/ords/r/myworkspace/myapp/login",
     "/help":    "/ords/r/myworkspace/myapp/help",
     "/contact": "/ords/r/myworkspace/myapp/contact-us",
     "/status":  "https://status.example.com",
   },
   ```

3. Save, then `npm run deploy` again.

Get each page's path the same way as for [`ROOT_REDIRECT`](#where-the-bare-address-goes): open the page through the proxy and copy everything in the address bar from `/ords/` onwards, leaving out anything after `?` (like `?session=…`).

✅ Correct: `"/login": "/ords/r/myworkspace/myapp/login",`

❌ Wrong: the whole Oracle address, e.g. `"/login": "https://abc123-mydb…oraclecloudapps.com/ords/r/…",`. Visitors would be sent to the Oracle address.

Good to know:

- **The address bar changes** to the real page (e.g. `/ords/r/myworkspace/myapp/login`). The short address is a way in, not a new name for the page: APEX builds its links from the real address, so it has to be the one showing.
- **Only the whole address matches.** `/Login` and `/login/` work too, but `/login/extra` doesn't, and goes to your database as normal.
- **Anything after `?` is passed on**, e.g. `/help?topic=billing` goes to `…/myapp/help?topic=billing`.
- **The bare address (`/`) isn't set here:** that's [`ROOT_REDIRECT`](#where-the-bare-address-goes). A `"/"` line in `REDIRECTS` is ignored.
- **With [`ALLOW_PATHS`](#serving-only-some-apps) set**, you don't need to list the short addresses there, but the pages they lead to must be allowed, or visitors get "Not found".
- **During [maintenance](#maintenance-mode)** short addresses show the maintenance page, like everything else.
- A mistyped line is skipped (that short address goes to your database as normal) and a line saying so appears in the Worker's logs.
- Each visit to a short address counts as one Worker request.

**Already using Cloudflare Redirect Rules for this?** They keep working: Cloudflare applies them before the Worker. `REDIRECTS` does the same job from your settings file, and also works on your `workers.dev` address and when testing locally.

---

## Hiding admin tools

**Recommended.** Your database doesn't just serve your apps; it also serves admin tools like **App Builder**, **Database Actions** and ORDS's **database management API**. Out of the box these are reachable on your public domain too, where they advertise themselves to anyone (and to automated attack tools).

You can make the Worker answer **"Not found"** for them on your domain. **You keep using them as normal on your database's own address**, `https://…oraclecloudapps.com/ords/…` (bookmark it). No extra login is involved.

### Turning it on

1. Open **`wrangler.jsonc`** and find `"BLOCK_PATHS"`. Each entry has `//` in front of it, which means it's switched off:

   ```jsonc
   "BLOCK_PATHS": [
     // "/ords/r/apex",        // App Builder, workspace & admin sign-in ...
     // "/ords/apex",          // shortcut to workspace sign-in
     ...
   ]
   ```

2. **Delete the `//` at the start of each line you want to switch on.** Only the first `//` on each line; the second one starts the description and stays. We recommend switching them all on:

   ```jsonc
   "BLOCK_PATHS": [
     "/ords/r/apex",        // App Builder, workspace & admin sign-in ...
     "/ords/apex",          // shortcut to workspace sign-in
     ...
   ]
   ```

3. Save and run `npm run deploy`. If you're testing locally, restart `npx wrangler dev`.

Leaving the commas at the end of each line is fine, even on the last one.

### What each entry hides

| Entry | Hides |
|---|---|
| `/ords/r/apex` | App Builder, workspace sign-in and instance administration, however they're reached: also through APEX's shared page addresses (`f?p=4550`, `wwv_flow.show?p_flow_id=4000`, form submits…), by number or by name |
| `/ords/apex` and `/ords/apex_admin` | Shortcuts to the workspace and administration sign-in |
| `/ords/sql-developer` and `/ords/*/_sdw` | Database Actions (SQL Developer Web) |
| `/ords/_` | The ORDS landing page and database management API |
| `/ords/*/_` | Per-schema REST-enabled SQL and database management API |
| `/ords/*/sign-in` | ORDS's sign-in page, which takes a **database** username and password (not your apps' own sign-in pages) |
| `/ords/*/soda` | The SODA document API, which accepts database passwords, including ADMIN's |
| `/adb` | Autonomous Database's own sign-in, used by Graph Studio and other database tools |
| `/graphstudio` | Graph Studio |
| `/oml` and `/omlusers` | Oracle Machine Learning notebooks and user administration |

The last five matter most: they're sign-in pages for your **database** accounts, so without them anyone can try ADMIN's password through your domain. Your database's address serves more than ORDS, and the Worker passes every path through unless it's listed here.

**How entries work:** each is the start of a path. `/ords/r/apex` blocks everything under it, but not `/ords/r/apex-reports` or your own apps. `*` stands for any one part of the path, such as a schema name. (So if you ever name an APEX workspace's URL `soda` or `sign-in`, its apps at `/ords/r/soda/…` would be hidden too; remove that entry if so.) Matching ignores capitals and the usual tricks for disguising a path (encoded characters, doubled slashes).

**How APEX's own apps are kept out:** besides its own `/ords/r/apex/…` pages, APEX serves *every* app, including App Builder and the workspace sign-in, through a few shared addresses that all apps' pages use (`/ords/wwv_flow.accept`, `/ords/wwv_flow.ajax`, `/ords/f?p=…` and so on). With `/ords/r/apex` on, the Worker checks which app each of those requests is for, in the address and in submitted forms, and refuses APEX's own:

- **By number:** APEX keeps 3000–8999 for its own apps, so those are refused.
- **By name (alias):** the first time a name is seen, the Worker asks your database whether `/ords/r/apex/<name>` exists, and remembers the answer. That keeps working when Oracle adds or renames apps in new APEX versions. Names are only looked up from the address; a name that appears only inside a submitted form, and hasn't been seen yet, is refused. APEX's own page submits always name their app in the address too, so this doesn't affect your apps.
- **Submits are checked as they stream through,** so uploads of any size work (up to Cloudflare's own limit, 100 MB on the free plan). A refused one is cut off just before its end, which your database ignores.
- **Page submits are checked as they pass through**, file uploads included (APEX's File Browse items upload as part of the page submit), so there's no size limit beyond Cloudflare's own (100 MB on the Free and Pro plans). The Worker reads only the few fields that name the app, without holding the rest in memory. A submit for one of APEX's own apps is cut off before its end, so the database never receives it whole, and the visitor gets "Not found". So does a submit the Worker can't read the way the database would (a malformed form, or a compressed one, which browsers don't send).
- **If you name one of your own apps like one of APEX's** (e.g. `app-builder` or `workspace-sign-in`), its submits are refused too. Rename it.

**Other changes:**
- **Hide Database Actions but keep App Builder on your domain:** switch on everything except `"/ords/r/apex"`, `"/ords/apex"` and `"/ords/apex_admin"`.
- **Block something else**, e.g. a REST module only partners should use: add its path as a new line, like `"/ords/admin/partner-api",`.
- **Switch it off again:** put the `//` back in front of every entry.

Save and run `npm run deploy` again.

**Good to know:**
- **This hides the tools; it doesn't lock them.** They're still reachable on the `oraclecloudapps.com` address, so your workspace passwords remain the real protection (see [Security notes](#security-notes)).
- **App Builder's Run button opens apps on the Oracle address** when you use App Builder there. To test what your users see, open the app on your own domain.

---

## Serving only some apps

**Optional, and the strictest setting.** `BLOCK_PATHS` hides the things you list. `ALLOW_PATHS` works the other way round: your domain serves **only** the apps and APIs you list, and everything else answers **"Not found"**. That includes App Builder, every admin tool, your other APEX apps and any REST API you didn't list. Use it when a domain is meant for one app, e.g. `pwa.yourdomain.com` for just your PWA.

### Turning it on

1. **Find your app's address and number.**
   - **Address:** open the app and copy the part of the address up to the app's name, e.g. `/ords/r/myworkspace/myapp` from `https://…/ords/r/myworkspace/myapp/home`.
   - **Number:** App Builder shows it next to the app's name (e.g. `100`), and it's in the old-style address `f?p=100`.
2. Open **`wrangler.jsonc`**, find `"ALLOW_PATHS"`, and list **both** (delete the `//` and put in your own):

   ```jsonc
   "ALLOW_PATHS": [
     "/ords/r/myworkspace/myapp",  // the app's pages
     "/ords/r/myworkspace/100",    // the same app's files (its number)
   ],
   ```

   **You need both lines.** APEX uses the app's name for its pages but its **number** for its files (icons, CSS, the PWA manifest's images). With only the first line, pages load without their images and styles.
3. If you have more apps on this domain, add two lines for each one. Add a line for any **REST API** your app calls from the browser, e.g. `"/ords/hr/api"`.
4. Set **`ROOT_REDIRECT`** to your app, e.g. `/ords/r/myworkspace/myapp/home`, since `/ords/` won't be served any more.
5. Save, then test locally (`npm run dev`) and click through every page of your app before you deploy with `npm run deploy`.

### What's let through automatically

APEX pages also use some addresses outside their own. The Worker allows these, **but only for the apps you listed**:

| Address | What it is | Let through when |
|---|---|---|
| `/i/…` | APEX's own CSS, JavaScript and images | Always (they're the same public files for everyone) |
| `/ords/wwv_flow.accept`, `wwv_flow.ajax`, `wwv_flow.show`, `wwv_flow.js_messages`… | Page submits, AJAX calls (Dynamic Actions, Interactive Grids…), messages | Every app the request names is one you listed. The Worker checks the address **and** the submitted form, so another app (e.g. App Builder's sign-in) can't be reached by submitting to it through your app |
| `/ords/apex_authentication.logout` | Signing out | Same as above |
| `/ords/apex_authentication.callback` | Returning from social sign-in (Google, Microsoft…) | Always (it names no app; it's tied to the visitor's session) |
| `/ords/f?p=100:…` | Old-style app addresses | The app number or name is one you listed |

**Listing a whole workspace** (`"/ords/r/myworkspace"`) serves every app in it. The Worker then can't tell which app a submit belongs to, so it lets all submits through.

### Good to know

- **`BLOCK_PATHS` still applies on top.** Anything it blocks stays blocked even if it's under an allowed path. With `ALLOW_PATHS` set you don't need `BLOCK_PATHS` for the admin tools, but leaving it on does no harm.
- **Something on a page doesn't work?** Run `npm run tail` (or watch the terminal running `npx wrangler dev`) and use the page. Every refused address is logged as `Not in ALLOW_PATHS: GET /ords/…`. Add the part you need, such as a workspace's shared files (`/ords/r/myworkspace/files`) or a REST API.
- **Large file uploads work.** The Worker checks which app each submit is for as it passes through, reading only the few fields that name the app, so there's no size limit beyond Cloudflare's own (100 MB on the Free and Pro plans). A submit for an app you didn't list is cut off before its end, so the database never receives it whole, and the visitor gets "Not found". So does a submit the Worker can't read the way the database would (a malformed form, or a compressed one, which browsers don't send).

---

## Making the proxy the only way in

Your database is still reachable at its own `…oraclecloudapps.com` address, so anyone can skip your domain, and everything you've set up on it (hidden admin tools, `ALLOW_PATHS`, Cloudflare rules), by going there instead. `ORIGIN_SECRET` lets your APEX apps tell the two apart: the Worker sends a password of your choosing to the database with every request, and your app refuses requests that don't have it.

It also makes visitors' IP addresses trustworthy. On the direct address anyone can fake theirs; through the Worker they can't (see [Known issue 3](#3-the-databases-ip-allow-list-sees-cloudflare)).

### Turning it on

1. **Make a password.** Any long random text works; this makes one:
   ```
   node -e "console.log(crypto.randomUUID() + crypto.randomUUID())"
   ```
2. **Put it in `wrangler.local.jsonc`**, never in `wrangler.jsonc` (that one is public):
   ```jsonc
   "ORIGIN_SECRET": "paste-it-here",
   ```
   It must be at least 16 characters, without spaces. If it isn't, the site shows "This site isn't set up yet" instead of quietly sending something else.
3. **Deploy** (`npm run deploy:local`). Nothing changes for visitors yet: the database receives the header but doesn't check it.
4. **Check it arrives.** On a test page, show `owa_util.get_cgi_env('X-PROXY-SECRET')`. Through your domain it should show the password; on the `oraclecloudapps.com` address it should be empty.
5. **Make your app check it.** In App Builder, open your app's **Shared Components → Security Attributes → Database Session → Initialization PL/SQL Code** and add:
   ```sql
   declare
     l_expected varchar2(200) := apex_app_setting.get_value('PROXY_SECRET');
     l_sent     varchar2(200) := owa_util.get_cgi_env('X-PROXY-SECRET');
   begin
     if l_expected is null or l_sent is null or l_sent <> l_expected then
       raise_application_error(-20001, 'Please use https://apex.yourdomain.com');
     end if;
   end;
   ```
   Then create an **Application Setting** called `PROXY_SECRET` (**Shared Components → Application Settings**) holding the same password. Keeping it in a setting, not in the code, keeps it out of your app's source if you export it to Git.

### Good to know

- **Visitors never see it.** It only travels from the Worker to your database: never back to the browser, never to Oracle's CDN, and never to another site via a redirect. A visitor who sends their own `X-Proxy-Secret` has it removed.
- **Deploying prints it.** `npm run deploy:local` lists every setting with (the start of) its value, so don't paste deploy output into issues or chats. It's also visible in plain text to anyone with access to your Cloudflare account's Worker settings.
- **Don't show request headers on a page.** A page that lists every header (like a debugging page) would show the password to anyone who opens it through your domain.
- **App Builder's "Run" button** opens your app on the `oraclecloudapps.com` address, which the check now refuses. Open the app through your domain while you develop, or put the check behind a **Build Option** that's off in your development copy.
- **Changing the password:** change the Application Setting and `ORIGIN_SECRET` together, then deploy. Visitors in between are refused, so do it at a quiet time.
- **Several Workers?** Put `ORIGIN_SECRET` in each environment (see [Two rules that catch people out](#two-rules-that-catch-people-out)).
- **Rather keep it out of files altogether?** Leave it out of `wrangler.local.jsonc` and run `npx wrangler secret put ORIGIN_SECRET` instead: Cloudflare stores it encrypted and never shows it again. Use one or the other, not both.

---

## Saving requests: Oracle's APEX CDN

Cloudflare's free plan allows **100,000 Worker requests a day**, and every file the browser loads from your domain counts. A single APEX page needs dozens of files (CSS, JavaScript, fonts, icons), so this adds up quickly.

Oracle publishes those same files on its free CDN at `https://static.oracle.com/cdn/apex/<version>/`. With **`"USE_ORACLE_CDN": true`** in `wrangler.jsonc` (the default), the Worker changes the addresses in each page so browsers fetch APEX's files from Oracle's CDN directly. Those requests never touch your Worker, so they don't count.

```
Without CDN:  browser ──► apex.yourdomain.com/i/26.1.5/Core.min.css     ← counts
With CDN:     browser ──► static.oracle.com/cdn/apex/26.1.5/Core.min.css ← doesn't count
```

**APEX upgrades are handled automatically.** The version number comes from the page itself, so when Oracle upgrades your database (say to 26.2.1), the Worker follows. There's nothing to change.

**It won't break if the CDN is behind.** Before using a new version, the Worker checks that the CDN actually has it. If it doesn't yet, those files keep coming through the Worker as normal, and it checks again every 10 minutes.

**What still counts:** pages, form submits, logins, AJAX calls, REST calls, and your app's own uploaded files (`#APP_FILES#`, `#WORKSPACE_FILES#`).

To turn it off, set `"USE_ORACLE_CDN": false` and run `npm run deploy`.

---

## When the database is down

If your database can't be reached, people opening one of your pages see a plain **"Temporarily unavailable"** page instead of a bare "Bad gateway". It's on by default (`"ERROR_PAGE": true`).

This happens most with **Always Free** databases, which Oracle stops after 7 days without use. Visitors then see this page until you start the database again in the OCI console.

- **It tries again by itself** every 30 seconds, so visitors get back in as soon as the database answers.
- **Use your own message** by putting text in place of `true`, e.g. `"ERROR_PAGE": "Payroll is being upgraded until 9am."`. It's shown as plain text: HTML tags appear as typed.
- **Switch it off** with `false`. Visitors then get the plain "Bad gateway" again.

**When it's shown:** when the database can't be reached at all, or answers 502, 503 or 504 (Oracle's "gateway" errors). Your app's own errors (404, 500 and the rest) pass through as before.

**Who sees it:** only people **opening a page** in a browser. APEX's AJAX calls, form submits, file downloads and REST API clients still get the plain error, so nothing that reads responses gets an HTML page it doesn't expect.

**Technical details:** a collapsed section on the page shows what kind of failure it was (no answer, or which error the database gave), the time in UTC and Cloudflare's **Ray ID** for the request. If a visitor sends you those, search `npm run tail` (or the Worker's logs in the Cloudflare dashboard) for the Ray ID to find the full error. The page never shows your database's hostname or the raw error message: either would tell anyone where to reach the database directly, around everything you've set up on your domain.

**Good to know:** the page contains no scripts and loads nothing from other sites. It's sent as `503` with `Retry-After`, so search engines treat it as temporary and keep your pages listed.

### Getting a notification

The Worker can send a push notification to your phone or desktop when your database stops answering, using **[ntfy](https://ntfy.sh)**, a free notification service with no account needed. It's the only notification service supported.

1. **Pick a topic name** that nobody could guess: anyone who knows it can read your alerts. This makes one:
   ```
   node -e "console.log('apex-' + crypto.randomUUID())"
   ```
2. **Subscribe to it** in the ntfy app (Android, iOS) or at `https://ntfy.sh/<your topic>` in a browser.
3. **Put it in `wrangler.local.jsonc`**, never in `wrangler.jsonc` (that one is public):
   ```jsonc
   "ALERT_NTFY": "https://ntfy.sh/apex-1b2c3d4e-…",
   ```
   Just the topic name works too. If you run your own ntfy server, use its address instead (`https://ntfy.example.com/<topic>`).
4. **Deploy** (`npm run deploy:local`).

To check it works, run `npm run dev:local -- --var ORIGIN_HOST:does-not-exist.invalid` and open http://localhost:8799/ords/. The alert should arrive within seconds.

An alert looks like this:

> **apex.yourdomain.com: database not answering**
> No answer from the database
> Site: apex.yourdomain.com · Page: /ords/r/myworkspace/myapp/home · Time (UTC): 2026-10-16 14:32:07 · Ray ID: 8f1e2d3c4b5a6978-LHR

- **When it's sent:** in the same situations as the error page (no answer, or 502, 503 or 504), and for every kind of request: AJAX calls, form submits and APIs too, and whether or not `ERROR_PAGE` is on.
- **How often:** at most once every 10 minutes from each Cloudflare server, so an outage sends a few alerts (one from each server your visitors reach), not one per failed request. There's no "back up" alert: the error page and your app recovering are the sign.
- **What it contains:** your domain, the page (without `?session=…` or anything else after the `?`), the time and the Ray ID. Never your database's hostname or the raw error, because the topic isn't private. Search your logs for the Ray ID to see the full error.
- **It never slows down or breaks your site.** It's sent after the visitor has their answer, and if ntfy is down or the setting is mistyped, it's simply skipped (`npm run tail` shows why).
- **Several Workers?** Put `ALERT_NTFY` in each environment you want alerts from; they can share one topic.

---

## Maintenance mode

While you upgrade APEX, load data or make other changes, you can take your domain offline with a proper **"Down for maintenance"** page. It uses the same look as the error page: your message, and it tries again by itself every 30 seconds, so visitors get back in on their own once you're done.

### Turning it on and off

1. In `wrangler.jsonc` (or `wrangler.local.jsonc`), set:
   ```jsonc
   "MAINTENANCE": "Upgrading APEX, back by 3pm",
   ```
   `true` shows a standard message instead. It's shown as plain text: HTML tags appear as typed.
2. Deploy (`npm run deploy`, or `npm run deploy:local`).
3. Do your work. **Check it on your database's own `oraclecloudapps.com` address**, which keeps working as normal, or through your domain if your IP is allowed (below).
4. Set it back to `"MAINTENANCE": false` and deploy again.

Without editing the file, you can also change `MAINTENANCE` in the Cloudflare dashboard (**Workers & Pages → your Worker → Settings → Variables and Secrets**). Your next deploy from the file sets it back to what the file says.

### Letting yourself in

To check the upgraded app **through your own domain** before reopening it to everyone, allow your IP address:

```jsonc
"MAINTENANCE_ALLOW_IPS": ["203.0.113.7", "2001:db8:1234:5678::/64"],
```

- Search "what is my IP" to find yours. Single addresses and ranges both work, for IPv4 and IPv6.
- **On IPv6, allow your `/64` range rather than your exact address:** home connections often change the last part of it.
- Put your real addresses in `wrangler.local.jsonc`, not in a public `wrangler.jsonc`.
- Allowed visitors use the site exactly as normal; everyone else sees the maintenance page.

### Good to know

- **Everything on your domain is covered:** pages, the bare address, AJAX calls and REST APIs. APEX's own AJAX calls and API clients get a plain `503 Down for maintenance` rather than the page.
- **Your database isn't contacted at all** while it's on, so there are no [ntfy alerts](#getting-a-notification) and nothing in its logs.
- **It's sent as `503` with `Retry-After`,** so search engines treat it as temporary and keep your pages listed.
- **Testing locally** (`npm run dev:local`) shows the maintenance page too, since local requests have no IP address to allow.

---

## Analytics (optional)

The Worker can add [Cabin](https://withcabin.com) analytics to your app pages. It's off by default, and Cabin is the only service supported.

**To switch it on:**

1. Add your domain (e.g. `apex.yourdomain.com`) in your Cabin dashboard.
2. In `wrangler.jsonc`, delete the first `//` on the `"cabin"` line in `ANALYTICS`:
   ```jsonc
   "ANALYTICS": {
     "cabin": { "customDomain": "" },   // Cabin (https://withcabin.com): ...
   }
   ```
3. Deploy. Visits show up in Cabin within a minute or so.

To switch it off, put the `//` back. In the Cloudflare dashboard, plain `cabin` works too.

**Good to know:**
- Only app pages are tracked: never admin tools, `localhost`, error pages or AJAX responses. Pages that already include Cabin aren't counted twice.
- It costs no Worker requests: browsers load Cabin's script and report to Cabin directly.
- No cookie consent banner is needed: Cabin sets no cookies and stores no personal data, including IP addresses (see Cabin's [privacy law compliance](https://docs.withcabin.com/privacy) page). This is general guidance, not legal advice.
- APEX session IDs aren't recorded. See [Known issue 8](#8-how-apex-pages-show-up-in-cabin).
- If an app sets a strict Content Security Policy, allow `https://scripts.withcabin.com` (or your custom domain, below) for scripts and `https://ping.withcabin.com` for connections.

### Getting past ad-blockers

Ad-blockers often block `scripts.withcabin.com`. On Cabin's Plus or Scale plans, the script can load from a subdomain of yours instead:

1. Add a DNS **CNAME** record, e.g. `cabin.yourdomain.com` → `custom.withcabin.com`. In Cloudflare, set it to **DNS only** (grey cloud). Avoid names like `analytics` or `stats`, which ad-blockers also block.
2. In Cabin's domain settings, enter the subdomain and click **Validate**.
3. Set `"customDomain": "cabin.yourdomain.com"` (just the hostname) and deploy.

A value that isn't a plain hostname is logged and ignored, and the standard script is used.

---

## Changing things later

Edit `wrangler.jsonc`, then run `npm run deploy` again. That's it.

**Publishing your own copy of this project?** To keep your Oracle hostname out of it, see [Keeping your address out of a public repository](#keeping-your-address-out-of-a-public-repository).

To watch live traffic and errors while you click around your site:

```
npm run tail
```

(Press **Ctrl + C** to stop.)

### Checking your deployment

To run a quick health and safety check against your live site:

```
npm run test:live -- https://apex.yourdomain.com
```

(Use your own address. It also works against a local test: `npm run test:live -- http://localhost:8799` while `npx wrangler dev` is running.)

It checks, among other things:
- your first page loads on your domain and contains no `oraclecloudapps.com` links
- plain `http://` is redirected to `https://`, and browsers are told to always use HTTPS
- the Worker can't be used to fetch other websites

It also tells you how many APEX files come from Oracle's CDN, and goes through 14 admin tools and database sign-in pages (App Builder, Database Actions, Graph Studio, SODA…), saying for each whether it's **hidden** or **REACHABLE** on your domain. Every line says `PASS`, `FAIL` or `INFO`; anything marked `FAIL` needs looking at. It only reads pages: it never signs in or changes anything, and your address is only typed on the command line, never saved.

### Checking your usage

The free plan allows **100,000 requests a day** across all your Workers (see [Free plan limits](#6-free-plan-limits)). There are two ways to see how many you've used.

**In the dashboard:** **Workers & Pages → Overview** shows today's total for the account. **Workers & Pages → your Worker → Metrics** shows that Worker's requests and errors over time.

**From the command line:** `npm run usage` prints something like:

```
Today (since 00:00 UTC): 3,412 of 100,000 requests (3.4%), 12 errors
  pretius-ords-cf-proxy                        3,412
Resets in 7h 21m
Yesterday: 9,870 requests (9.9%), 40 errors
```

It needs a **read-only Cloudflare API token** (one-time setup):

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), open **My Profile** (top right) → **API Tokens** → **Create Token**, and choose **Create Custom Token**.
2. Give it a name like `usage (read-only)`. Under **Permissions**, choose **Account** → **Account Analytics** → **Read**. Under **Account Resources**, choose your account.
3. Click **Continue to summary** → **Create Token**, and copy the token. Cloudflare shows it only once.
4. Find your **account ID**: run `npx wrangler whoami` and copy the **Account ID** column.
5. In this project's folder, create a file called **`.env`** containing these two lines:

   ```
   CF_ANALYTICS_ACCOUNT_ID=paste-your-account-id-here
   CF_ANALYTICS_TOKEN=paste-your-token-here
   ```

   `.env` is gitignored, so it's never committed.
6. Run `npm run usage`.

> **Use exactly these names.** Wrangler reads `.env` too, and uses `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and the older `CF_API_TOKEN` and `CF_ACCOUNT_ID` for deploying. A read-only token under one of those names would make `npm run deploy` fail. The `CF_ANALYTICS_…` names are only read by `npm run usage`.

The numbers come from Cloudflare's analytics, so they can lag a few minutes and are close estimates on busy days.

### Removing a Worker

To delete your Worker from Cloudflare (for example, a test you no longer need):

```
npm run undeploy
```

It first shows which Worker it's about to delete and its domain, then asks you to confirm. To see that without deleting anything, add `-- --dry-run`.

- **Your site stops working** on your domain and on its `workers.dev` address. Afterwards, check your domain's **DNS** → **Records** in the Cloudflare dashboard and delete any record left over for that address (e.g. `apex`).
- **Your database isn't touched.** Nothing changes on Oracle Cloud, and your apps still work on the `oraclecloudapps.com` address.
- **Your files stay as they are**, so `npm run deploy` puts it back within a minute or two.

**Several Workers ([Option C](#option-c-several-workers-one-per-app-or-database))?** Say which one: `npm run undeploy -- --env reports-app`. Without `--env` it refuses, so you can't delete the wrong one by accident; to delete the main Worker, use `npm run undeploy -- --main`. If another settings file deploys the same Worker (the same `"name"`), it warns you: it's deleted whichever file you deployed it from.

---

## Troubleshooting

**`npm` or `node` is "not recognized" / "command not found"**
Node.js isn't installed, or the terminal was open before you installed it. Install Node.js, then close and reopen the terminal.

**`npm install` says it can't find `package.json`**
You're not in the project folder. Redo Step 2.

**Local test shows a page that isn't yours, or "address already in use"**
Something else on your computer is using port 8799. Pick another number: in `wrangler.jsonc`, change **both** numbers in `"dev": { "port": 8799, "host": "localhost:8799" }` (e.g. to `8800` and `localhost:8800`), restart `npx wrangler dev`, then open `http://localhost:8800/`. Changing only one of them makes links on your pages point at the wrong port.

**The browser jumps to `...oraclecloudapps.com` instead of staying on your address**
`ORIGIN_HOST` in `wrangler.jsonc` doesn't match your database's hostname. Check it against Step 4, save, then restart `npx wrangler dev` or run `npm run deploy` again.

**"This site isn't set up yet: ORIGIN_HOST must be set…"**
`ORIGIN_HOST` in `wrangler.jsonc` is empty, or set to your own domain instead of the Oracle one. Fix it as in [Step 5](#step-5-put-your-address-into-wranglerjsonc), then deploy again. With the Deploy button, edit `wrangler.jsonc` in your copy of the project on GitHub/GitLab.

**"Not found" for App Builder, Database Actions or the ORDS landing page**
If you've switched on entries in `BLOCK_PATHS`, that's the admin-tools block list doing its job. Use your database's own `…oraclecloudapps.com` address for those tools, or change `BLOCK_PATHS` (see [Hiding admin tools](#hiding-admin-tools)). If one of **your own apps** shows "Not found", check it isn't matched by an entry in `BLOCK_PATHS`; `npm run tail` shows a `Blocked …` line for every blocked request.

**`ORDS-13002` / `403 Forbidden` when logging in to APEX**
The proxy fixes this automatically. If you still see it, `ORIGIN_HOST` is probably wrong (see above). Run `npm run tail`, try logging in again, and look for a line ending `refused (403): origin=…`; it shows the `Origin` that was sent to Oracle, which should be `https://` followed by your Oracle hostname.

**Deploy fails saying a DNS record already exists**
Your domain already has a record with that name. In the Cloudflare dashboard go to your domain → **DNS** → **Records**, delete the record for that name (e.g. `apex`), and run `npm run deploy` again.

**"Could not route to /client/v4/accounts/…" or authentication errors**
Run `npx wrangler login` again.

**The custom domain doesn't load yet**
New certificates can take a few minutes. Also check your domain shows **Active** in the Cloudflare dashboard.

**"Temporarily unavailable" instead of your app**
The Worker can't reach your database, or Oracle answered with a gateway error. Check that the database is **Available** in the OCI console; Always Free databases stop themselves after 7 days without use. `npm run tail` shows an `Upstream fetch failed` or `Origin answered 503` line with the detail. See [When the database is down](#when-the-database-is-down).

**Your database has an IP allow-list (Access Control List)**
All traffic now comes from Cloudflare, not your users. Add [Cloudflare's IP ranges](https://www.cloudflare.com/ips/) to the database's access control list, or the proxy will be blocked.

---

## Known issues

These come from running as a pure Worker in front of Oracle's shared Autonomous Database endpoint. None of them can be fixed inside the Worker; each has a workaround where one exists.

### 1. The database still thinks it's on the Oracle hostname

In APEX (**Help → About**, or `OWA_UTIL.GET_CGI_ENV`), `SERVER_NAME` and `HTTP_HOST` show `…oraclecloudapps.com`, not your domain.

**Why:** Oracle's front door decides which database a request belongs to from its hostname. It only knows the Oracle name, so the Worker must send that. Sending your domain instead (in `Host` or the standard `Forwarded` header) gets a **404**, and the other common headers (`X-Forwarded-Host`, `X-Forwarded-Server`, `X-Original-Host`, `X-Host`) are ignored.

**Impact:** visitors usually don't see it. Pages, redirects and REST links are rewritten to your domain on the way out, and cookies are kept on your domain, including URLs APEX builds from `SERVER_NAME` (e.g. App Builder's **Run Application** button), as long as they reach the browser through the Worker. It matters if your own APEX/PL/SQL code reads these values for anything that doesn't pass back through the Worker (see issue 2).

**Workaround:** don't build URLs from `HTTP_HOST` / `SERVER_NAME`. Use relative URLs or `APEX_PAGE.GET_URL` inside the app.

### 2. Links sent outside the browser use the Oracle hostname

The Worker can only rewrite what passes back through it. Anything the database sends **directly** never passes through it, such as:

- emails sent with `APEX_MAIL` (password resets, notifications)
- calls the database makes to other systems, or to your own REST services
- absolute URLs your code stores in tables

If those contain URLs built from `HTTP_HOST`, they point at `…oraclecloudapps.com`. The links still work, but they bypass your domain.

**Workaround:** store your public address (e.g. `https://apex.yourdomain.com`) in an **APEX application setting** or substitution string and use it whenever you build an absolute link.

### 3. The database's IP allow-list sees Cloudflare

Every request reaches Oracle from Cloudflare's network, so **IP allow-lists (Access Control Lists) on the database** must allow [Cloudflare's IP ranges](https://www.cloudflare.com/ips/). That effectively opens the database to anything running on Cloudflare, including other people's Workers. To restrict who can use your site, do it in Cloudflare (e.g. **Cloudflare Access** or WAF rules), and see [Making the proxy the only way in](#making-the-proxy-the-only-way-in).

**Visitor IP addresses are fine.** The Worker passes the real one on, and Oracle puts it in `REMOTE_ADDR`, so APEX's activity logs and your own code see the visitor, not Cloudflare. Good to know:

- **IPv6 visitors' addresses arrive in square brackets** (e.g. `[2a0e:…]`). Allow for that if your code compares or stores addresses, and make sure columns hold at least 45 characters.
- **The full chain** (visitor, then Cloudflare's servers) is in `owa_util.get_cgi_env('X-FORWARDED-FOR')`. The `HTTP_X_FORWARDED_FOR` form is empty on Autonomous Database.
- **Through your domain, nobody can fake it**: the Worker replaces any `X-Forwarded-For` a visitor sends.
- **On the direct `oraclecloudapps.com` address, anyone can.** Oracle takes `REMOTE_ADDR` from whatever `X-Forwarded-For` the visitor sends, so a request with `X-Forwarded-For: 1.2.3.4` shows up as coming from `1.2.3.4`. That's Oracle's behaviour, with or without this proxy. Don't base security decisions (IP-based authorization, audit trails) on `REMOTE_ADDR` unless your app only accepts requests through the proxy ([Making the proxy the only way in](#making-the-proxy-the-only-way-in)).

### 4. Your Oracle hostname is replaced in text responses

`REWRITE_PAGE_LINKS` (on by default) replaces the Oracle hostname with your domain in HTML, JSON, CSS, JavaScript, XML and text responses. If your **data** contains that hostname on purpose (e.g. a REST API returning a stored Oracle URL), readers see your domain instead.

It recognises the ways APEX writes links today; a future APEX version could add a new one. If a link ever points at `…oraclecloudapps.com`, it still works but takes the visitor off your domain: please report it as an issue, with the page it happened on.

`"REWRITE_PAGE_LINKS": false` turns it off. Redirects and cookies are still handled, but links inside pages then point at the Oracle hostname.

### 5. Large text responses use more memory

Text responses are read into memory so the hostname can be replaced; images and other files stream straight through. To protect the Worker's memory, **text responses over 5 MB are passed through unchanged**, so any Oracle-hostname links inside them stay as they are.

### 6. Free plan limits

Cloudflare's free plan includes **100,000 Worker requests per day**. Every request to your domain counts. Once you pass the limit, visitors get a Cloudflare error page until the count resets at midnight UTC.

The Worker keeps this down by loading APEX's own files from Oracle's CDN (see [Saving requests](#saving-requests-oracles-apex-cdn)), so what mostly counts is page loads, form submits and AJAX calls. A busy site may still need the paid Workers plan ($5/month for 10 million requests). To see how close you are, see [Checking your usage](#checking-your-usage).

The free plan also allows only **10 ms of processing per request**. Ordinary APEX pages fit comfortably, but rewriting a very large page or JSON response can go over it, and that request fails with a Cloudflare error. The paid plan's limit is far higher. For production, see [Is it suitable for production?](#is-it-suitable-for-production)

### 7. With the CDN on, visitors' browsers also contact Oracle's CDN

When `USE_ORACLE_CDN` is `true` (the default), visitors' browsers download APEX's CSS, JavaScript, fonts and images straight from `static.oracle.com`, not through your domain. This means:

- **Visitors can see the `static.oracle.com` addresses** in their browser's developer tools, and Oracle's CDN sees their IP addresses.
- **If Oracle's CDN has an outage,** APEX pages load without styles or scripts until it recovers. Setting `USE_ORACLE_CDN` to `false` and redeploying works around it.
- **If your app sets a strict Content Security Policy,** add `https://static.oracle.com` to it, or the browser will block those files.

Set `USE_ORACLE_CDN` to `false` if any of these matter to you.

### 8. How APEX pages show up in Cabin

Only applies if you've switched on `"cabin"` in `ANALYTICS`.

Cabin records each page's **path** but not its query parameters (everything after the `?`), apart from UTM campaign tags (`utm_source=…` and so on). APEX keeps the session ID in a query parameter (e.g. `…/home?session=70508…`), along with item values, `request=` and checksums, so **none of these are recorded by Cabin**, and each page is listed once whatever session it was opened in.

- **Old-style `f?p=` addresses all show as one page.** In `/ords/f?p=100:1:70508…` the app, page and session are all in the `p` query parameter, so Cabin lists every such visit as just `/ords/f`. Friendly URLs (`/ords/r/<workspace>/<app>/<page>`, the default since APEX 20.1) are listed page by page.

Cabin also receives screen width, page load time, time on page and scroll depth, plus the referring page's address *without* its query string. It uses no cookies.

**APEX modal dialogs count as page views.** Dialogs are separate pages loaded in a frame, so each opened dialog is counted too.

---

## Security notes

- **This is a proxy, not a lock.** Your database is still reachable directly at its `…oraclecloudapps.com` address, so anything you set up in Cloudflare (the admin-tools block list, Access, WAF rules, rate limits) can be bypassed by going there. To force all traffic through Cloudflare, use [`ORIGIN_SECRET`](#making-the-proxy-the-only-way-in) and/or restrict the database with an access control list (see [Known issue 3](#3-the-databases-ip-allow-list-sees-cloudflare)), and keep APEX's own authentication as your real protection. **If you do restrict the database, also allow your own IP address**, or, with App Builder [hidden on your domain](#hiding-admin-tools), you'll lock yourself out of it.
- **Don't use header-based sign-in** (APEX's "HTTP Header Variable" authentication, e.g. trusting Cloudflare Access's `Cf-Access-Authenticated-User-Email`). Anyone can send that header straight to your `…oraclecloudapps.com` address, bypassing Cloudflare, and sign in as whoever they like.
- **HTTPS only.** Visitors arriving over plain `http://` are redirected to `https://`, so sign-in forms are never sent unencrypted. Responses also carry the Worker's own one-year `Strict-Transport-Security` header, so browsers skip plain `http://` entirely after their first visit. (`localhost` is exempt for testing.)
- **Analytics runs someone else's code in your app.** With `ANALYTICS` on, Cabin's script loads in your app pages, including sign-in pages, and can see everything on them. That's normal for any analytics service, but only turn it on if you trust Cabin, and leave it off for apps that handle sensitive data.
- **Your Worker also has a `workers.dev` address.** Once your own domain works, switch that one off so there's only one public way in: add `"workers_dev": false` to `wrangler.jsonc` and deploy (or **Workers & Pages → your Worker → Settings → Domains & Routes**, disable `workers.dev`). This matters most if you add Cloudflare security rules (WAF, rate limiting, Access): they only protect **your own domain**, and the `workers.dev` address skips them.
- **Anyone can use up your request allowance.** Every request counts towards your Workers plan, so a flood of requests can exhaust the free plan's daily 100,000 (taking the site down until midnight UTC) or add to a paid plan's bill. A Cloudflare **rate limiting rule** on your domain (**Security → WAF → Rate limiting rules**) stops this before the Worker runs.
- **Your APEX cookie settings matter.** If an app's session cookie is set to `SameSite=None` (see the app's security / session settings in App Builder), browsers send it even on requests started by other websites. ORDS's origin check still blocks those form posts, but `Lax` is safer unless the app needs to be embedded in other sites.
- **Restrict which websites may call your REST APIs.** By default ORDS lets *any* website read REST responses in the visitor's browser, including with their login cookie (`Access-Control-Allow-Origin` is set to whichever site asks, with `Access-Control-Allow-Credentials: true`). This is ORDS's own behaviour; the Worker neither causes nor fixes it. In each REST module, set **Origins Allowed** to your own domain (e.g. `https://apex.yourdomain.com`), and keep APEX session cookies at `SameSite=Lax` (see above).
- **Private downloads aren't cached by Cloudflare.** Cloudflare's cache ignores cookies, so a logged-in user's file could otherwise be served to someone else. The Worker bypasses the cache for everything except APEX's public `/i/` files, and only for plain `/i/` addresses: disguised ones such as `/i/..;/ords/…` are never cached.
- **Root domain or subdomain, both are fine.** Oracle's own `Strict-Transport-Security` header includes `includeSubDomains`, which on `yourdomain.com` would force HTTPS on every other subdomain of yours for a year. The Worker replaces it with its own, which only covers the address the Worker is on, so your other subdomains are unaffected.
- **Visitors can't send forwarding headers** (`X-Forwarded-Host`, `X-Original-URL` and similar) through to your database; only the Worker sets those.
- **Requests only ever go to your `ORIGIN_HOST`.** The Worker never lets the requested path pick a different site, even for tricky paths like `//other.site/` or `/\other.site/`.
- **Cross-site request forgery protection stays on.** Only form posts from your own domain are presented to ORDS as same-site; posts started by any other website are passed on unchanged so ORDS can reject them.
- **Logs:** the Cloudflare dashboard keeps only the Worker's own log lines (blocked requests, database errors, alerts), not a record of every request. Those records would hold full URLs, which for APEX include session IDs (`?session=…`). `npm run tail` still shows every request live. To store every request as well, e.g. while chasing a problem, set `"invocation_logs": true` under `"observability"` in `wrangler.jsonc` and redeploy; to store nothing at all, set `"enabled": false`.

---

## How it works (for the curious)

`src/index.js` forwards every request to your database, keeping the same path, and passes the answer back. On the way back it replaces your Oracle hostname with your own in:

- **redirects**, so the browser stays on your domain
- **HTML / JSON / CSS / JavaScript**, e.g. the `links` in ORDS REST responses

**Cookies** aren't rewritten; they don't need to be. Oracle sends APEX's cookies without a `Domain` setting, so the browser files them under whichever address it's talking to: your domain. As a safety net, if a cookie ever does arrive with a `Domain` setting (which would tie it to the Oracle address, and the browser would reject it), the Worker removes that setting so the cookie stays on your domain. Removing it is safer than changing it to your domain: a cookie with no `Domain` goes back only to that exact address, never to your other subdomains. Names, values, paths and security flags are never changed.

With `USE_ORACLE_CDN` on, it also changes APEX's static file addresses (`/i/<version>/…`) to Oracle's CDN, once it has confirmed the CDN has that version.

On the way in, it adjusts the `Origin` and `Referer` headers so ORDS accepts form posts and logins. ORDS rejects requests that look like they come from another site, as protection against cross-site request forgery (CSRF). The Worker only translates these headers when they're **your own domain**. Requests started by any other website are passed on unchanged, so ORDS can still reject them.

---

## For contributors

Changes to `src/index.js` are covered by an automated test suite (Node.js 22.23.4, 24.22.1, 26.12.1 or newer):

```
npm test
```

It takes about a second and needs no Cloudflare account or database: each test replaces the network with a fake Oracle and a fake CDN, sends the Worker a crafted request, and checks what comes out. The tests live in `test/`, one file per area:

| File | Covers |
|---|---|
| `config.test.js` | `ORIGIN_HOST` accepted as pasted; clear setup message when missing or pointing at itself |
| `open-proxy.test.js` | Requests can only ever go to `ORIGIN_HOST` |
| `csrf.test.js` | Only your own domain's `Origin` / `Referer` are translated |
| `rewrite-links.test.js` | Oracle hostname replaced in every encoding; redirects; cookie `Domain` settings removed |
| `cdn.test.js` | Oracle CDN rewrite, version check and limits |
| `block-paths.test.js` | `BLOCK_PATHS`, including disguised paths, APEX's own apps reached through the shared addresses (by number, alias or form field), and what must stay reachable |
| `recommended-list.test.js` | The recommended `BLOCK_PATHS` list is the same everywhere it's written out (Worker, `wrangler.jsonc`, multi-Worker example, Deploy button, README, tests) |
| `allow-paths.test.js` | `ALLOW_PATHS`: only the listed apps, including their submits and AJAX calls; other apps refused however they're named |
| `hardening.test.js` | HTTPS redirect, header stripping, cache bypass, errors, large and non-UTF-8 bodies |
| `alert-ntfy.test.js` | `ALERT_NTFY`: one alert per outage window, sent in the background, never naming the database or breaking the site |
| `maintenance.test.js` | `MAINTENANCE`: off by default; page for visitors, plain 503 for AJAX and APIs, database never contacted; allowed IPs and IPv4/IPv6 ranges get in |
| `error-page.test.js` | `ERROR_PAGE`: shown only to page visits when the database is down; AJAX, submits and APIs keep the plain error; own message escaped |
| `origin-secret.test.js` | `ORIGIN_SECRET`: sent only to the database, never to visitors or the CDN; visitors' own copies removed; bad values refused |
| `analytics.test.js` | `ANALYTICS`: off unless Cabin is switched on (object, list or text form); added once to app pages only, never to admin tools, localhost or errors; Cabin's `customDomain`, with a safe fallback |

**GitHub Actions** (`.github/workflows/test.yml`) runs `npm ci`, `npm test` and a build check (`npx wrangler deploy --dry-run`) on every push and pull request. A red ✗ on a commit or pull request means something broke. Nothing is deployed and no secrets are needed.

If you fix a bug, please add a test that fails without your fix. Keep your own database address out of commits (see below).

**Found a security problem?** Please report it privately, not in a public issue: see [SECURITY.md](SECURITY.md).

By submitting a contribution you agree it's licensed under the same licence as the project (Apache 2.0, section 5).

### Keeping your address out of a public repository

Only needed if you publish your own copy of this project (or contribute back) and don't want your `oraclecloudapps.com` hostname visible. Keep `wrangler.jsonc` with `"ORIGIN_HOST": ""` and put your real settings in a private copy instead:

1. Copy the file:
   - Windows: `copy wrangler.jsonc wrangler.local.jsonc`
   - Mac: `cp wrangler.jsonc wrangler.local.jsonc`
2. Put your hostname (and any other changes) in **`wrangler.local.jsonc`**. It's listed in `.gitignore`, so it's never uploaded.
3. Use the `:local` versions of the commands, which read that file:

   ```
   npm run dev:local        (instead of npx wrangler dev)
   npm run deploy:local     (instead of npm run deploy)
   npm run tail:local       (instead of npm run tail)
   npm run undeploy:local   (instead of npm run undeploy)
   ```

Remember that `wrangler.local.jsonc` is a separate copy: if you change a setting in `wrangler.jsonc`, change it there too.

**Several Workers ([Option C](#option-c-several-workers-one-per-app-or-database))?** The same idea works: copy `wrangler.multi-example.jsonc` to **`wrangler.multi.local.jsonc`** (also never uploaded), put your real settings in it, and add `--env <name>` after `--`:

```
npm run dev:multi:local -- --env dashboard-app
npm run deploy:multi:local -- --env dashboard-app
npm run tail:multi:local -- --env dashboard-app
npm run undeploy:multi:local -- --env dashboard-app
```

Leave off `-- --env <name>` for the main Worker (except with `undeploy:multi:local`, which needs `-- --main` instead).

---

## Licence

Copyright 2026 Pretius Limited. Licensed under the [Apache License, Version 2.0](LICENSE).

Written by [Matt Mulvaney](https://www.linkedin.com/in/matt-mulvaney-541a659) at Pretius.

In short: you're free to use, change and share this project, including commercially, at no cost. If you share it (changed or not), keep the `LICENSE` and `NOTICE` files and the copyright notices, and mark any files you changed. The licence doesn't give permission to use the Pretius name or logo, and the software comes with no warranty. The [full licence](LICENSE) is what counts; this summary is just a guide.

# Fieldline — Industrial Sourcing Intelligence

AI-powered sourcing tool for pipes, valves, fittings, and flanges.
Enter a part number or upload a nameplate photo — the AI searches the web and
returns distributor contacts, manufacturer info, spec sheets, and cross-references.

---

## Quick Start

### 1. Prerequisites
- [Node.js 18+](https://nodejs.org/) installed on your machine or server

### 2. Install
```bash
# Unzip the package, then:
cd fieldline
npm install
```

### 3. Add your API key
```bash
cp .env.example .env
```
Open `.env` and paste in your Anthropic API key:
```
ANTHROPIC_API_KEY=sk-ant-XXXXXXXX...
```
Get a key at https://console.anthropic.com/settings/keys

### 4. Run
```bash
npm start
```
Open your browser to **http://localhost:3000**

For development with auto-restart on file changes:
```bash
npm run dev
```

---

## Project Structure
```
fieldline/
├── server.js          ← Express proxy server (keeps API key off the client)
├── package.json
├── .env.example       ← Copy to .env and add your API key
├── .gitignore
├── README.md
└── public/
    └── index.html     ← The full frontend app
```

---

## Deploying to a Server (optional)

Any Linux box or cloud VM works. Example with a $6/mo DigitalOcean droplet:

```bash
# On the server:
git clone <your-repo> fieldline
cd fieldline
npm install
cp .env.example .env
nano .env                # add your API key

# Run persistently with PM2:
npm install -g pm2
pm2 start server.js --name fieldline
pm2 startup             # auto-restart on reboot
pm2 save
```

Point your domain's DNS A record at the server IP, then use
[nginx](https://nginx.org/) or [Caddy](https://caddyserver.com/) as a reverse
proxy on port 80/443 for HTTPS.

---

## Security Notes
- The `.env` file is in `.gitignore` — never commit it
- The API key never leaves the server
- The `/api/search` endpoint forwards only the fields the frontend needs
- The browser sends only form fields; model, prompt, tools and output length are fixed on the server
- Searches and takeoffs are rate-limited per IP
- Admin log endpoints are off unless `ADMIN_TOKEN` is set

---

## Customization
- **System prompt**: edit `SEARCH_SYSTEM_PROMPT` in `server.js`
- **Model**: set `ANTHROPIC_MODEL` in `.env`
- **Rate limits**: set `SEARCHES_PER_HOUR` / `TAKEOFFS_PER_HOUR` in `.env`
- **Usage dashboard**: set `ADMIN_TOKEN` in `.env`, then open `https://yourdomain/admin`
- **Learning loop**: users rate each result (👍/👎 + correction). Approve corrections in `/admin` → *Review queue*;
  they become verified knowledge injected into every matching search. Answers confirmed by 2+ visitors are added
  automatically. Add staff knowledge directly under *Verified knowledge* (per part, per manufacturer, or global).
- **Takeoffs**: each PDF page / image is read separately (2 at a time) and the results are totalled in code
  (`takeoff-logic.js`): tagged items counted once across sheets, pipe footage → cut allowance → joints, and
  gaskets/studs/nuts from flanged-joint counts via the built-in ASME B16.5 RF table (Class 150/300/600, ½"–24").
  `MAX_TAKEOFF_SHEETS` (default 40).
- **Result cache**: `CACHE_DAYS` in `.env` (default 14)
- **Admin logs**: set `ADMIN_TOKEN` in `.env`, then `curl -H "x-admin-token: <token>" https://yourdomain/api/admin/logs`
- **Product type list**: add/remove options in the `<select id="typeSelect">` dropdown
- **Port**: change `PORT=3000` in `.env`

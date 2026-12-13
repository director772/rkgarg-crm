# Smart CRM — Cloudflare version (RK Garg Jeans)

App ab Cloudflare pe chalta hai: **tez screens, turant save**. Data Cloudflare ke database (D1) mein,
aur Google Sheet har 5 minute mein update hoti hai (report + backup). Sheet mein kiya badlav bhi app mein jaata hai.

Link: **https://rkgarg-crm.pages.dev**

---

## Folder mein kya hai

| Folder / file | Kya hai |
|---|---|
| `public/index.html` | App ki screen (wahi purani screen, ab Cloudflare se) |
| `functions/api/[[path]].js` | `/api/...` requests ko server code tak bhejta hai |
| `src/` | Server ka saara logic (login, calls, visits, reports, legacy, sheet sync) |
| `schema.sql` | Database ki tables (ek baar D1 Console mein chalana hai) |
| `wrangler.toml` | Cloudflare settings (database ka link) |
| `apps-script/` | Google Sheet ke Apps Script mein daalne wali 2 files |
| `test/` | Testing ke liye (Cloudflare pe nahi chalta) |

---

## Setup (ek baar)

### 1. Database ki tables
Kuch nahi karna — app pehli baar chalte hi tables khud bana leta hai (`schema.sql` wali).

### 2. Cloudflare Pages se app live karo
1. **Workers & Pages → Create → Pages → Connect to Git**
2. GitHub connect karo, repo **rkgarg-crm** chuno
3. Project name: `rkgarg-crm`
4. Framework preset: **None** · Build command: *(khaali)* · Build output directory: `public`
5. **Save and Deploy**

### 3. Sync ka secret daalo
1. Pages project **rkgarg-crm → Settings → Variables and Secrets → Add**
2. Type: **Secret** · Name: `SYNC_KEY` · Value: *(chat mein diya hua lamba code)*
3. Save → **Deployments** → latest pe **⋯ → Retry deployment**

### 4. Google Sheet ke Apps Script mein
1. Sheet → **Extensions → Apps Script**
2. **+ → Script** → naam `CloudflareSync` → `apps-script/CloudflareSync.gs` ka content paste
3. **Setup.gs** ko `apps-script/Setup.gs` se badlo (menu mein Cloudflare buttons aate hain)
4. ⚙️ **Project Settings → Script Properties → Add**:
   - `CF_URL` = `https://rkgarg-crm.pages.dev`
   - `CF_SYNC_KEY` = wahi secret jo step 3 mein daala
5. Save, phir Sheet ko refresh karo

### 5. Test (purana app chalta rahega)
1. Sheet menu **Smart CRM → Cloudflare: 1) Sheet ka data app mein copy** → `COPY` likho
2. Naye link pe apne login se sab check karo (yahan ki entries baad mein dobara copy se mit jaayengi)

### 6. Asli shuruaat (shaam ko, jab koi kaam na kar raha ho)
1. Staff purana app band kare
2. Menu → **1) Sheet ka data app mein copy** dobara (taaza data)
3. Menu → **2) Sync chalu karo**
4. Staff ko naya link do. Purana Google app: Apps Script → **Deploy → Manage deployments → Archive**

> ⚠️ Sync chalu hone ke baad **purana Google app use mat karna**. Uski entries Sheet mein jaayengi par
> app mein nahi, aur 5 minute baad Sheet app ke data se overwrite ho jaayegi.

---

## Owner Dashboard (naya)
- **Upar ek hi filter:** din (Aaj / Kal / 7 din / Is mahine / Pichhla mahina / 3 mahine / apni date) + CRM — saare tab pe lagta hai
- **4 tab:**
  - 📞 **Aaj ka kaam** — "Ek nazar mein" 12 number (naye lead, call, baat, interested, dukaan aaye, maal liya, late, aaj baaki, naye call baaki, pehli call kitni der mein) + late follow-up + 2 ghante ki calling
  - 👥 **Team** — har CRM ka report card (call, baat %, interested, maal liya, 100 baat me se maal, pehli call), **roz ka call target** (CRM ko My Calls pe patti dikhti hai), late kitne din purana CRM-wise
  - 📋 **Reports** — Funnel, State, Daily MIS, customer ka haal, visits, source (purana sab yahin)
  - 📊 **Analysis** — mahine dar mahine trend, is mahine vs pichhla mahina, product ki demand, source / product / shehar / pincode ka nateeja (kitno ne maal liya), naqsha, late kitna purana, naye lead ko pehli call kitni der mein
- Har number pe dabao → customer list
- Speed / Cloudflare: Team aur Analysis ka data sirf tab kholne pe aata hai (background mein kabhi nahi), aur 60 second yaad rehta hai — tab badlo to dobara nahi padhta. Naqsha sirf Analysis tab pe load hota hai.

## Naye customer sabke liye
- Jis customer pe abhi tak call nahi hui, wo **sab CRM** ki My Calls mein aata hai (chahe kisi ek CRM ko diya ho)
- Jo CRM pehli call save karta hai, customer **usi ka** ho jaata hai (CRM column badal jaata hai), follow-up bhi wahi karega
- Jo customer kisi ki screen pe khula hai wo 15 minute tak usi ke liye rukta hai, taaki 2 log ek hi customer ko phone na karein

## Koi CRM job chhod de
- Owner → **Manage Users** → us CRM ki line mein **Remove Access**
- Chuno ki uske chalu customer kis CRM ko dene hain → confirm
- Login turant band, chalu customer + pending visits naye CRM ko (follow-up date wahi), purani call history uske naam se safe
- Pehle se hataye CRM ke customer atke hon toh unki line mein **Customers doosre CRM ko do**

## WhatsApp Ad se lead apne aap (Click-to-WhatsApp ads)
- Ad pe click karke jo customer WhatsApp pe message karta hai, wo **apne aap app mein naya customer** ban jaata hai
  (Source: **Meta Ad**, note mein ad ka naam + customer ka pehla message)
- Sab CRM ki "naye customer" line mein **sabse upar** aata hai. Jo pehle call kare, customer uska
- Mobile pehle se app mein hai to naya nahi banta: note lagta hai "WhatsApp Ad se dobara aaya" aur customer
  uske CRM ki **aaj ki list** mein aa jaata hai (band customer bhi dobara khul jaata hai)
- Customer 6 digit **pincode** bheje aur app mein pincode khaali ho to pincode, city, state apne aap bhar jaate hain
- Normal chat (dost, supplier) ke message pe app kuch nahi padhta, kuch nahi likhta — Cloudflare limit bachi rehti hai

### Setup (ek baar)
1. Cloudflare → Pages project **rkgarg-crm → Settings → Variables and Secrets → Add**
   - Type: **Secret** · Name: `WA_HOOK_KEY` · Value: *(chat mein diya hua lamba code)*
   - Save → **Deployments** → latest pe **⋯ → Retry deployment**
2. Check: browser mein `https://rkgarg-crm.pages.dev/api/wa-webhook?key=<WA_HOOK_KEY>` kholo →
   "WhatsApp link sahi hai." aana chahiye
3. WhatsApp provider (Coexistence wala, taaki number phone ke Business app pe bhi chalta rahe) ke panel mein
   **Webhook URL** daalo: `https://rkgarg-crm.pages.dev/api/wa-webhook?key=<WA_HOOK_KEY>`
   - **DoubleTick:** web.doubletick.io → Settings → Webhooks → Create New Webhook → URL daalo → apna WhatsApp number chuno →
     Messaging mein **MESSAGE_RECEIVED** aur **CALL_TO_WHATSAPP_MESSAGE_RECEIVED** chuno → Save
   - **360dialog / Meta ka asli format** bhejne wala koi bhi provider: wahi URL, "incoming messages" ke liye
4. Phone ke WhatsApp Business app mein **Settings → Business tools → Greeting message** chalu karo, jaise:
   *"Namaste! RK Garg Jeans mein swagat hai. Apna 6 digit pincode bhejiye taaki hum transport aur rate bata sakein."*

> Phone ka WhatsApp Business app kam se kam **har 13 din mein ek baar** kholna zaroori hai, warna Meta jod tod deta hai.

## Sheet ke niyam (sync chalu hone ke baad)
- Leads, CallLog, Users, Team, CRM Visits, LegacyReview mein cell badlo → kuch second mein app mein
- Leads mein neeche nayi row (Mobile + naam) → app mein naya customer, ID apne aap
- **Row delete ya sort mat karna** — delete/close app se karein, ya Status badlein
- **Password** Sheet se nahi badlega (Manage Users se)
- Koi badlav app mein nahi gaya toh us cell pe note aayega "App mein NAHI gaya: …"

## Free limit (rows read) kaise bachta hai
- App mein jo bhi line badalti hai, uska ek chhota note (SyncLog) banta hai
- Har 5 minute Sheet poochti hai "#N ke baad kya badla?" aur sirf wahi lines leti hai (kuch na badla = kuch nahi padha)
- AuditLog mein sirf nayi lines judti hain
- Menu **Abhi app se Sheet update karo** = poori Sheet dobara (zaroorat ho tabhi)

## Speed / plan
Free Cloudflare plan abhi ke data ke liye kaafi hai. Agar kabhi screen pe "Server error … exceeded" aaye
(bahut bada data), toh Workers Paid plan ($5/mahina) le lein — code badalna nahi padega.

## Developer tests
```
npm test                         # API + WhatsApp ad leads, on local SQLite
node test/browser_test.js        # real index.html in a simulated browser
node test/sync_test.mjs          # Apps Script sync file against a local server
```

## Meta Lead Form wali Google Sheet → CRM (apne aap)

Meta Instant Form ke lead ek Google Sheet (RK GARG LEADS) me aate hai. Us Sheet me `apps-script/LeadSheetToCRM.gs` lagta hai,
jo har 1 minute me sirf nayi lines `POST /api/form-leads?key=<LEAD_FORM_KEY>` pe bhejta hai (code: `src/formleads.js`).

- Meta lead id (`l:…`) ek hi baar judti hai (`FormInbox` table) — Sheet dobara bheje to bhi duplicate nahi.
- Mobile CRM me nahi → naya lead (Source "Meta Ad", product / shehar / kitne piece bhar ke). Campaign ke naam me CRM ka naam
  (jaise "FORMS FOR KHUSHI") → usi CRM ka; warna pool.
- Mobile pehle se hai → naya lead nahi. CRM ne wahi lead haath se daala tha (1 din ke andar) → sirf khaali product/shehar + note.
  Purana customer dobara aaya → note + uske CRM ki aaj ki list (band ho to dobara khulta hai).
- Videshi / galat number → chhoda.
- Sheet me "CRM me gaya?" column me har line ka nateeja likha jaata hai.

Setup: Cloudflare me Secret `LEAD_FORM_KEY` (16+ akshar) → Sheet me script paste → menu CRM → "CRM se jodo" → key daalo.

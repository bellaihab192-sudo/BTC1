const PORT = Number(Bun.env.PORT || 3000);
const NODE = (Bun.env.BTC_NODE_URL || "http://btc-testnet.railway.internal:8080").replace(/\/$/, "");

const style = `
:root{color-scheme:dark;--bg:#080d18;--panel:#121d30;--line:#293954;--gold:#f5c15d;--muted:#aab6c9}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:#f5f7fb;font:16px system-ui,sans-serif}
header{padding:18px 5%;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;border-bottom:1px solid var(--line)}
.brand{font-weight:850;color:var(--gold);font-size:21px}nav{display:flex;gap:16px;flex-wrap:wrap}a{color:var(--gold);text-decoration:none}
main{max-width:1000px;margin:38px auto;padding:0 18px}.muted{color:var(--muted);line-height:1.8}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px;margin:12px 0}
button{background:var(--gold);color:#111827;border:0;padding:11px 16px;border-radius:9px;font-weight:700}
pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#c7d3e6;font-size:12px}
footer{padding:25px 5%;color:#8391a8;border-top:1px solid var(--line);margin-top:45px}
`;
const shell = (title, body) => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | BTC Network</title><style>${style}</style></head><body><header><div class="brand">₿ BTC NETWORK</div><nav><a href="/">الرئيسية</a><a href="/wallet">المحفظة</a><a href="/swap">التبديل</a><a href="/explorer">مستكشف الشبكة</a></nav></header><main>${body}</main><footer>BTC Network · Testnet / Candidate · لا ترسل أموالاً حقيقية.</footer></body></html>`;

const home = shell("الشبكة الرسمية", `
<section><p class="muted">شبكة BTC التجريبية</p><h1>بوابة شبكة BTC</h1><p class="muted">استخدم المحفظة لإنشاء عنوان واستقبال BTC التجريبي وإرسال المعاملات الموقعة. صفحة التبديل تعرض فقط الأسواق التي يمكن التحقق من وجودها فعلياً.</p></section>
<div class="grid">
<section class="card"><h2>المحفظة</h2><p class="muted">إنشاء محفظة محلية، نسخ احتياطي مشفر، استقبال وإرسال BTC.</p><a href="/wallet">فتح المحفظة ←</a></section>
<section class="card"><h2>التبديل</h2><p class="muted">عرض الأصول والمسارات المتاحة. لا يتم إظهار سعر أو سيولة غير موجودة.</p><a href="/swap">فتح التبديل ←</a></section>
<section class="card"><h2>مستكشف الشبكة</h2><p class="muted">هوية الشبكة وملخصها وذاكرة المعاملات.</p><a href="/explorer">فتح المستكشف ←</a></section>
</div><section class="card"><h2>حالة العقدة</h2><pre id="state">جارٍ الاتصال…</pre></section>
<script>fetch('/api/v1/network/identity',{cache:'no-store'}).then(r=>r.json()).then(x=>document.getElementById('state').textContent=JSON.stringify(x,null,2)).catch(e=>document.getElementById('state').textContent='تعذر الاتصال بالعقدة: '+e)</script>
`);

const explorer = shell("مستكشف الشبكة", `
<h1>مستكشف شبكة BTC</h1><p class="muted">بيانات مباشرة من عقدة الشبكة المرتبطة.</p>
<div class="grid"><section class="card"><h3>هوية الشبكة</h3><pre id="identity">جارٍ التحميل…</pre></section><section class="card"><h3>ملخص السوق</h3><pre id="market">جارٍ التحميل…</pre></section><section class="card"><h3>ذاكرة المعاملات</h3><pre id="mempool">جارٍ التحميل…</pre></section></div>
<script>
for(const [id,path] of [['identity','/api/v1/network/identity'],['market','/api/v1/market/summary'],['mempool','/api/v1/node/mempool']]){
fetch(path,{cache:'no-store'}).then(async r=>{const t=await r.text();if(!r.ok)throw Error('HTTP '+r.status+' '+t);return JSON.parse(t)}).then(x=>document.getElementById(id).textContent=JSON.stringify(x,null,2)).catch(e=>document.getElementById(id).textContent=String(e));
}
</script>`);

async function proxy(req, path) {
  const url = new URL(req.url);
  const target = NODE + path + url.search;
  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: {"content-type": req.headers.get("content-type") || "application/json"},
      body: ["GET","HEAD"].includes(req.method) ? undefined : await req.text(),
      signal: AbortSignal.timeout(15000)
    });
    const headers = new Headers();
    for (const key of ["content-type","cache-control","content-disposition"]) {
      const value = upstream.headers.get(key);
      if (value) headers.set(key, value);
    }
    headers.set("cache-control","no-store");
    return new Response(upstream.body,{status:upstream.status,headers});
  } catch (e) {
    return Response.json({error:"BTC node unavailable",detail:String(e)},{status:502});
  }
}

Bun.serve({
  hostname:"0.0.0.0",
  port:PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health" || url.pathname === "/healthz") return Response.json({status:"ok",service:"btc-official-web"});
    if (url.pathname === "/") return new Response(home,{headers:{"content-type":"text/html; charset=utf-8"}});
    if (url.pathname === "/explorer") return new Response(explorer,{headers:{"content-type":"text/html; charset=utf-8"}});
    if (url.pathname === "/wallet" || url.pathname === "/swap") {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("GET required",{status:405});
      const page = await Bun.file(url.pathname.slice(1) + ".html").text();
      return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
    }
    if (url.pathname === "/tx" || url.pathname === "/mine" || url.pathname.startsWith("/api/")) return proxy(req,url.pathname);
    return new Response("Not found",{status:404});
  }
});

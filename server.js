const PORT = Number(Bun.env.PORT || 3000);
const NODE = (Bun.env.BTC_NODE_URL || "http://btc-testnet.railway.internal:8080").replace(/\/$/, "");

const html = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BTC Network | الشبكة الرسمية</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#080d18;color:#f5f7fb;font:16px system-ui, sans-serif}
header{border-bottom:1px solid #263247;padding:18px 5%;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
.brand{font-weight:800;color:#f5c15d;font-size:21px}nav{display:flex;gap:18px;flex-wrap:wrap}a{color:#f5c15d;text-decoration:none}
main{max-width:1000px;margin:42px auto;padding:0 18px}.hero{padding:34px 0}.hero h1{font-size:clamp(28px,5vw,46px);margin:0 0 12px}.muted{color:#aab6c9;line-height:1.8}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:16px}.card{background:#121d30;border:1px solid #293954;border-radius:16px;padding:20px;margin:12px 0}
.status{font-weight:700}.ok{color:#57d69a}.bad{color:#ff8585}button{background:#f5c15d;color:#111827;border:0;padding:11px 16px;border-radius:9px;font-weight:700}
pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#c7d3e6;font-size:12px}footer{padding:28px 5%;color:#8391a8;border-top:1px solid #263247;margin-top:48px}
</style></head>
<body><header><div class="brand">₿ BTC NETWORK</div><nav><a href="/">الرئيسية</a><a href="/wallet">المحفظة</a><a href="/swap">التبديل</a><a href="/explorer">مستكشف الشبكة</a></nav></header>
<main><section class="hero"><p class="muted">الشبكة التجريبية • Testnet</p><h1>مرحباً بك في شبكة BTC</h1><p class="muted">بوابة الشبكة الرسمية. تعرض حالة اتصال عقدة الشبكة، وتوفر نقاط الدخول لخدمات المحفظة والمستكشف والتبديل بحسب الخدمات المتاحة فعلياً.</p></section>
<div class="grid"><section class="card"><h3>حالة الشبكة</h3><p id="state" class="status">جارٍ فحص العقدة…</p><p id="identity" class="muted">يتم الاتصال بعقدة BTC.</p><button onclick="checkNode()">تحديث الحالة</button></section>
<section class="card"><h3>المحفظة</h3><p class="muted">واجهة المحفظة غير مفعّلة حتى ربط وظائف المفاتيح والتوقيع والتخزين الآمن.</p><a href="/wallet">فتح صفحة المحفظة ←</a></section>
<section class="card"><h3>التبديل</h3><p class="muted">لا توجد حالياً مجمعات سيولة موثّقة أو جسور متعددة الشبكات مرتبطة بهذه البوابة.</p><a href="/swap">تفاصيل التبديل ←</a></section>
<section class="card"><h3>مستكشف الشبكة</h3><p class="muted">استعلامات الكتل والمعاملات ستظهر عند تفعيل واجهات API المقابلة في العقدة.</p><a href="/explorer">فتح المستكشف ←</a></section></div>
<section class="card"><h3>معلومات الاتصال</h3><pre id="details">لم يتم جلب البيانات بعد.</pre></section></main>
<footer>BTC Network • هذه نسخة Testnet وليست إعلاناً عن إطلاق Mainnet أو وجود سيولة فعلية.</footer>
<script>
async function checkNode(){const s=document.getElementById('state'),i=document.getElementById('identity'),d=document.getElementById('details');s.textContent='جارٍ الفحص…';try{const r=await fetch('/api/v1/network/identity');const t=await r.text();d.textContent=t.slice(0,3000);if(!r.ok)throw Error('HTTP '+r.status);s.textContent='العقدة متصلة';s.className='status ok';i.textContent='تم الاتصال بواجهة هوية الشبكة.'}catch(e){s.textContent='العقدة غير متاحة';s.className='status bad';i.textContent=String(e);d.textContent=String(e)}}checkNode();
</script></body></html>`;

const pages = {
  "/wallet": ["المحفظة", "إنشاء المحفظة وإرسال واستقبال BTC غير متاحين بعد. لا تدخل عبارة الاسترداد أو المفاتيح الخاصة في هذه الصفحة. يلزم تنفيذ تخزين مفاتيح آمن وتوقيع معاملات واختبارات قبل تفعيلها."],
  "/swap": ["التبديل", "التبديل غير مفعّل حالياً. لا توجد مجمعات سيولة أو عقود جسور متعددة الشبكات تم التحقق منها وربطها بهذه الخدمة. لن نعرض أسعاراً أو أرصدة وهمية."],
  "/explorer": ["مستكشف الشبكة", "يعرض المستكشف حالياً حالة اتصال API فقط. يلزم التأكد من واجهات الكتل والمعاملات قبل عرض بيانات السلسلة."]
};
const page = (title, body) => `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | BTC</title><body style="font:17px system-ui;background:#080d18;color:#f5f7fb;padding:32px;line-height:1.9"><a style="color:#f5c15d" href="/">← العودة للرئيسية</a><h1>${title}</h1><p>${body}</p></body></html>`;

Bun.serve({
  hostname: "0.0.0.0",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health" || url.pathname === "/healthz") return Response.json({status:"ok",service:"btc-official-web"});
    if (url.pathname.startsWith("/api/")) {
      try {
        const upstream = await fetch(NODE + url.pathname + url.search, {
          method: req.method,
          headers: {"content-type": req.headers.get("content-type") || "application/json"},
          body: ["GET","HEAD"].includes(req.method) ? undefined : await req.text(),
          signal: AbortSignal.timeout(12000)
        });
        return new Response(upstream.body, {status:upstream.status,headers:{"content-type":upstream.headers.get("content-type") || "application/json","cache-control":"no-store"}});
      } catch (e) { return Response.json({error:"BTC node unavailable",detail:String(e)}, {status:502}); }
    }
    if (url.pathname === "/") return new Response(html,{headers:{"content-type":"text/html; charset=utf-8"}});
    if (pages[url.pathname]) return new Response(page(...pages[url.pathname]),{headers:{"content-type":"text/html; charset=utf-8"}});
    return new Response("Not found",{status:404});
  }
});

const PORT = Number(Bun.env.PORT || 3000);
const NODE = (Bun.env.BTC_NODE_URL || "http://btc-testnet.railway.internal:8080").replace(/\/$/, "");
const noStore = {"cache-control":"no-store"};
async function proxy(req,path){
  const url=new URL(req.url);
  try{
    const upstream=await fetch(NODE+path+url.search,{
      method:req.method,
      headers:{"content-type":req.headers.get("content-type")||"application/json"},
      body:["GET","HEAD"].includes(req.method)?undefined:await req.text(),
      signal:AbortSignal.timeout(15000)
    });
    const headers=new Headers();
    for(const key of ["content-type","content-disposition"]){
      const value=upstream.headers.get(key); if(value) headers.set(key,value);
    }
    headers.set("cache-control","no-store");
    headers.set("x-content-type-options","nosniff");
    return new Response(upstream.body,{status:upstream.status,headers});
  }catch(e){
    return Response.json({error:"BTC node unavailable",detail:String(e)},{status:502,headers:noStore});
  }
}
Bun.serve({
  hostname:"0.0.0.0",port:PORT,
  async fetch(req){
    const url=new URL(req.url);
    if(url.pathname==="/health"||url.pathname==="/healthz")
      return Response.json({status:"ok",service:"btc-official-web"},{headers:noStore});
    if(url.pathname==="/ready"){
      try{
        const r=await fetch(NODE+"/api/v1/network/identity",{signal:AbortSignal.timeout(5000),headers:noStore});
        if(!r.ok) throw Error("node returned HTTP "+r.status);
        const identity=await r.json();
        return Response.json({status:"ready",node:"reachable",network_id:identity.chain_id,symbol:identity.symbol},{headers:noStore});
      }catch(e){return Response.json({status:"degraded",node:"unreachable",detail:String(e)},{status:503,headers:noStore});}
    }
    if(url.pathname==="/"){
      if(req.method!=="GET"&&req.method!=="HEAD") return new Response("GET required",{status:405});
      const page=await Bun.file("index.html").text();
      return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"strict-origin-when-cross-origin"}});
    }
    if(["/explorer","/wallet","/swap"].includes(url.pathname)){
      if(req.method!=="GET"&&req.method!=="HEAD") return new Response("GET required",{status:405});
      try{
        const page=await Bun.file(url.pathname.slice(1)+".html").text();
        return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"strict-origin-when-cross-origin"}});
      }catch{return new Response("Page unavailable",{status:500});}
    }
    if(url.pathname==="/chain"||url.pathname==="/tx"||url.pathname.startsWith("/api/"))
      return proxy(req,url.pathname);
    return new Response("Not found",{status:404,headers:noStore});
  }
});

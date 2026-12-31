import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const html=readFileSync(new URL("./exchange.html",import.meta.url),"utf8");

describe("BNB-to-native BTC reverse conversion UI",()=>{
  test("renders order, target address, deposit and TXID controls",()=>{
    for(const id of ["bnbToNativeBtcPanel","reverseSourceAsset","reverseSourceAmount","reverseTargetAddress",
      "createReverseBtcOrder","sendReverseBnbDeposit","reverseBnbTransactionHash","submitReverseBnbTransaction",
      "reverseBnbOrderRows"]) expect(html).toContain('id="'+id+'"');
  });
  test("creates orders through the authenticated reverse-order API",()=>{
    expect(html).toContain('read("/api/v1/exchange/bridge/native-target-addresses")');
    expect(html).toContain('fetch("/api/v1/exchange/bridge/reverse-orders"');
    expect(html).toContain('fetch("/api/v1/exchange/bridge/reverse-orders/"+encodeURIComponent(id)+"/transaction"');
  });
  test("wallet transfer opens the BNB provider signature prompt on chain 56",()=>{
    expect(html).toContain('window.__btcBnbReverseDepositSend=async');
    expect(html).toContain('method:"eth_chainId"');
    expect(html).toContain('"0x38"');
    expect(html).toContain('method:"eth_sendTransaction"');
  });
  test("all inline exchange page scripts parse as JavaScript",()=>{
    const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
      .filter(match=>{const tag=match[0].slice(0,match[0].indexOf(">"));const type=tag.match(/\btype=["']([^"']+)/i)?.[1]?.toLowerCase();return !/\bsrc=/i.test(tag)&&(!type||type==="text/javascript"||type==="application/javascript");})
      .map(match=>match[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for(const [index,source] of scripts.entries()){try{new Function(source);}catch(error){throw new Error("inline script "+index+" syntax error: "+error.message);}}
  });
  test("UI explicitly leaves native BTC settlement disabled until backend approval",()=>{
    expect(html).toContain("لا يُحرر BTC إلا بعد إثبات الإيداع والتأكيدات وموافقة المراجعة");
    expect(html).toContain("لا يوجد تحرير BTC تلقائي");
  });
});

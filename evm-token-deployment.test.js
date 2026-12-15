import {describe,expect,test} from "bun:test";
import {buildErc20Deployment,parseTokenSupply} from "./evm-token-deployment.js";
describe("fixed-supply EVM token deployment preparation",()=>{
 test("converts human token amounts into exact base units",()=>{
  expect(parseTokenSupply("123.45",2)).toBe("12345");
  expect(parseTokenSupply("1",18)).toBe("1000000000000000000");
 });
 test("rejects excess precision, zero supply, and malformed amounts",()=>{
  expect(()=>parseTokenSupply("1.001",2)).toThrow("more decimal places");
  expect(()=>parseTokenSupply("0",18)).toThrow("positive");
  expect(()=>parseTokenSupply("-1",18)).toThrow();
 });
 test("compiles the reviewed fixed-supply ERC-20 and ABI-encodes constructor data",async()=>{
  const result=await buildErc20Deployment({tokenName:"Mainnet Demo",tokenSymbol:"MDT",decimals:18,initialSupply:"1000000000000000000000",ownerAddress:"0x1111111111111111111111111111111111111111"});
  expect(result.initCode.startsWith("0x")).toBe(true);
  expect(result.initCode.length).toBeGreaterThan(1000);
  expect(result.compilerVersion).toContain("0.8.30");
  expect(result.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
 });
});

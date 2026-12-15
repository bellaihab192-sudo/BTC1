import solc from "solc";
import { createHash } from "node:crypto";

const WORD_BYTES=32;
const UINT256_MAX=(1n<<256n)-1n;
function word(value) {
  const n=BigInt(value);
  if(n<0n || n>UINT256_MAX) throw new Error("constructor integer is outside uint256 range");
  return n.toString(16).padStart(64,"0");
}
function dynamicString(value) {
  const bytes=Buffer.from(value,"utf8");
  const padded=Math.ceil(bytes.length/WORD_BYTES)*WORD_BYTES;
  return word(bytes.length)+bytes.toString("hex").padEnd(padded*2,"0");
}
export function parseTokenSupply(amount,decimals) {
  if(!Number.isInteger(decimals)||decimals<0||decimals>36) throw new Error("token decimals must be from 0 to 36");
  const raw=String(amount??"").trim();
  if(!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(raw)) throw new Error("initial supply must be a positive decimal amount");
  const [whole,fraction=""]=raw.split(".");
  if(fraction.length>decimals) throw new Error("initial supply has more decimal places than the token supports");
  const base=BigInt(whole)*10n**BigInt(decimals)+BigInt((fraction+"0".repeat(decimals)).slice(0,decimals)||"0");
  if(base<=0n||base>UINT256_MAX) throw new Error("initial supply must be positive and fit uint256");
  return base.toString();
}
export async function buildErc20Deployment({tokenName,tokenSymbol,decimals,initialSupply,ownerAddress}) {
  if(typeof tokenName!=="string"||!tokenName.trim()||tokenName.length>80) throw new Error("invalid token name");
  if(typeof tokenSymbol!=="string"||!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,19}$/.test(tokenSymbol)) throw new Error("invalid token symbol");
  if(!Number.isInteger(decimals)||decimals<0||decimals>36) throw new Error("invalid token decimals");
  if(!/^0x[0-9a-fA-F]{40}$/.test(ownerAddress)||/^0x0{40}$/i.test(ownerAddress)) throw new Error("invalid token owner address");
  const supply=BigInt(initialSupply);
  if(supply<=0n||supply>UINT256_MAX) throw new Error("invalid initial supply");
  const source=await Bun.file(new URL("./contracts/BitcoinMainnetToken.sol",import.meta.url)).text();
  const input={language:"Solidity",sources:{"BitcoinMainnetToken.sol":{content:source}},settings:{optimizer:{enabled:true,runs:200},outputSelection:{"*":{"*":["evm.bytecode.object","evm.deployedBytecode.object"]}}}};
  const output=JSON.parse(solc.compile(JSON.stringify(input)));
  const errors=(output.errors||[]).filter(item=>item.severity==="error");
  if(errors.length) throw new Error("ERC-20 compilation failed: "+errors.map(item=>item.message).join("; "));
  const bytecode=output.contracts?.["BitcoinMainnetToken.sol"]?.BitcoinMainnetToken?.evm?.bytecode?.object;
  if(!bytecode||!/^[0-9a-f]+$/i.test(bytecode)) throw new Error("compiled ERC-20 creation bytecode is unavailable");
  const nameTail=dynamicString(tokenName.trim());
  const symbolTail=dynamicString(tokenSymbol.trim());
  const headWords=5;
  const nameOffset=headWords*WORD_BYTES;
  const symbolOffset=nameOffset+(nameTail.length/2);
  const args=word(nameOffset)+word(symbolOffset)+word(decimals)+word(supply)+word(BigInt(ownerAddress))+nameTail+symbolTail;
  const runtimeBytecode=output.contracts?.["BitcoinMainnetToken.sol"]?.BitcoinMainnetToken?.evm?.deployedBytecode?.object;
  if(!runtimeBytecode||!/^[0-9a-f]+$/i.test(runtimeBytecode)) throw new Error("compiled ERC-20 runtime bytecode is unavailable");
  const initCode="0x"+bytecode+args;
  const sourceSha256=createHash("sha256").update(source).digest("hex");
  return {initCode,runtimeBytecode:"0x"+runtimeBytecode,initialSupply:supply.toString(),ownerAddress,compilerVersion:solc.version(),sourceSha256,contractName:"BitcoinMainnetToken"};
}

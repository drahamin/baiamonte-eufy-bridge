/** RFC 8878 sections 3.1.1.1/2: locate a complete frame before invoking zlib.
 * Node's synchronous decoder can return partial output for truncated input.
 * 0 = incomplete, -1 = invalid/over budget. No compression is implemented here.
 * https://www.rfc-editor.org/rfc/rfc8878.html#section-3.1.1
 */
export function zstdFrameLength(b: Buffer, max = 16 * 1024 * 1024): number {
 if (b.length < 5) return 0;
 if (b.readUInt32LE(0)!==0xfd2fb528 || b[4]! & 8 || b.length>max) return -1;
 const f=b[4]!, single=!!(f&32), sizes=[0,1,2,4], fcs=[single?1:0,2,4,8][f>>6]!;
 let at=5;
 if(!single){if(b.length<=at)return 0;const wd=b[at++]!, base=2**(10+(wd>>3));if(base+base/8*(wd&7)>max)return -1;}
 at+=sizes[f&3]!;
 if(b.length<at+fcs)return 0;
 if(fcs){const n=fcs===8?b.readBigUInt64LE(at):BigInt(b.readUIntLE(at,fcs)+(fcs===2?256:0));if(n>BigInt(max))return -1;}
 at+=fcs;
 for(let blocks=0;blocks<8192;blocks++){
  if(b.length<at+3)return 0;
  const h=b.readUIntLE(at,3),type=(h>>1)&3,size=h>>>3;at+=3;
  if(type===3||size>128*1024)return -1;
  at+=type===1?1:size;
  if(at>max)return -1;
  if(b.length<at)return 0;
  if(h&1){at+=(f&4)?4:0;return b.length<at?0:at;}
 }
 return -1;
}

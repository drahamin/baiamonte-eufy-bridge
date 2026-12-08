import {describe,it,expect} from "vitest";
import {zstdCompressSync} from "node:zlib";
import {zstdFrameLength} from "../zstd-frame.js";
describe("bounded complete Zstandard frames",()=>{
 it("waits at every partial frame boundary",()=>{const b=zstdCompressSync(Buffer.from("XZYH"+"frame".repeat(1000)));for(let i=0;i<b.length;i++)expect(zstdFrameLength(b.subarray(0,i))).toBe(0);expect(zstdFrameLength(b)).toBe(b.length);});
 it("returns the first complete frame in a concatenated stream",()=>{const a=zstdCompressSync(Buffer.from("first")),b=zstdCompressSync(Buffer.from("second"));expect(zstdFrameLength(Buffer.concat([a,b]))).toBe(a.length);});
 it("rejects reserved frame bits, block types and oversized allocations",()=>{const b=zstdCompressSync(Buffer.from("sample"));const reserved=Buffer.from(b);reserved[4]|=8;expect(zstdFrameLength(reserved)).toBe(-1);expect(zstdFrameLength(b,4)).toBe(-1);const huge=Buffer.alloc(13);huge.writeUInt32LE(0xfd2fb528);huge[4]=0xe0;huge.writeBigUInt64LE(1n<<40n,5);expect(zstdFrameLength(huge)).toBe(-1);const block=Buffer.from([0x28,0xb5,0x2f,0xfd,0x20,0,7,0,0]);expect(zstdFrameLength(block)).toBe(-1);});
});

"""Native-writer oracle, step 2 — see scripts/oracle-native.ts."""
import io, json, sys, pyembroidery as pe
def build(plan):
    p = pe.EmbPattern()
    for i, b in enumerate(plan["blocks"]):
        if i > 0: p.add_command(pe.TRIM); p.add_command(pe.COLOR_CHANGE)
        p.add_thread({"rgb": int(b["rgb"])})
        for c in b["cmds"]:
            k=c[0]
            if k=="s": p.add_stitch_absolute(pe.STITCH,int(c[1]),int(c[2]))
            elif k=="j": p.add_stitch_absolute(pe.JUMP,int(c[1]),int(c[2]))
            elif k=="t": p.add_command(pe.TRIM)
            elif k=="stop": p.add_command(pe.STOP)
    p.add_command(pe.END); return p
W={"exp":(pe.write_exp,pe.read_exp),"pes":(lambda p,f:pe.write_pes(p,f,{"version":1}),pe.read_pes),"dst":(pe.write_dst,pe.read_dst)}
ok=True
for case in json.load(open(sys.argv[1])):
    for fmt,(w,r) in W.items():
        buf=io.BytesIO(); w(build(case["split"][fmt]),buf); ref=buf.getvalue(); mine=bytes(case[fmt])
        sig=lambda d:[(x,y,c&0xff) for x,y,c in r(io.BytesIO(d)).stitches if (c&0xff)!=pe.JUMP]
        nt=lambda d:len(r(io.BytesIO(d)).threadlist)
        f = sig(mine)==sig(ref) and nt(mine)==nt(ref)
        ok&=f
        print(f"{case['name']:26} {fmt}: functional={f} bytes_identical={mine==ref} ({len(mine)} vs {len(ref)})")
        if not f:
            a,b=sig(mine),sig(ref); i=next((k for k in range(min(len(a),len(b))) if a[k]!=b[k]),None); print("   first diff",i, a[i-2:i+3] if i is not None else (len(a),len(b)), b[i-2:i+3] if i is not None else "")
print("ALL PASS" if ok else "FAILURES")
sys.exit(0 if ok else 1)

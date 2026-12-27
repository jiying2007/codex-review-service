'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync,spawnSync}=require('node:child_process');
const release=fs.readFileSync(path.join(__dirname,'../.github/workflows/release.yml'),'utf8');
const SHA='a'.repeat(40),DIGEST='sha256:'+'1'.repeat(64);
const idx=release.indexOf('      - name: Verify registry-bound BuildKit provenance and SBOM for both platforms');
const start=release.indexOf("          node - <<'NODE'\n",idx);
const end=release.indexOf('\n          NODE',start);
assert.ok(idx>=0&&start>idx&&end>start,'release must retain a real Node BuildKit verifier');
const verifier=release.slice(start+"          node - <<'NODE'\n".length,end)
  .split('\n').map(line=>line.replace(/^          /,'')).join('\n');
const hex=n=>'sha256:'+n.repeat(64);
function manifests(){
  const arches=['amd64','arm64'],sha=[hex('a'),hex('b')];
  return {schemaVersion:2,mediaType:'application/vnd.oci.image.index.v1+json',
    manifests:[
      ...arches.map((architecture,i)=>({mediaType:'application/vnd.oci.image.manifest.v1+json',
        digest:sha[i],platform:{os:'linux',architecture}})),
      ...arches.map((_,i)=>({mediaType:'application/vnd.oci.image.manifest.v1+json',
        digest:hex(i===0?'c':'d'),platform:{os:'unknown',architecture:'unknown'},
        annotations:{'vnd.docker.reference.type':'attestation-manifest',
          'vnd.docker.reference.digest':sha[i]}}))
    ]};
}
const platformProvenance=()=>Object.fromEntries(['amd64','arm64'].map(arch=>
  ['linux/'+arch,{SLSA:{builder:{id:'buildkit'},buildType:'https://mobyproject.org/buildkit@v1'}}]));
const platformSBOM=()=>Object.fromEntries(['amd64','arm64'].map(arch=>
  ['linux/'+arch,{SPDX:{SPDXID:'SPDXRef-DOCUMENT',spdxVersion:'SPDX-2.3'}}]));
function fixture(t,{index=manifests(),provenance=platformProvenance(),
  sbom=platformSBOM(),digest=DIGEST}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'service-oci-evidence-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const values={index,provenance,sbom};
  for(const [name,value] of Object.entries(values))
    fs.writeFileSync(path.join(dir,'release-oci-'+name+'.json'),JSON.stringify(value));
  fs.mkdirSync(path.join(dir,'scripts'));
  fs.copyFileSync(path.join(__dirname,'../scripts/oci-scan-targets.js'),path.join(dir,'scripts/oci-scan-targets.js'));
  const imageRef='ghcr.io/jiying2007/codex-review-service:7.6.2';
  fs.writeFileSync(path.join(dir,'OCI_SCAN_TARGETS.json'),JSON.stringify({schemaVersion:1,imageRef,indexDigest:digest,
    platforms:['amd64','arm64'].map((arch,i)=>({platform:'linux/'+arch,imageRef:imageRef+'@'+hex(i===0?'a':'b'),
      manifestDigest:hex(i===0?'a':'b'),configDigest:hex(i===0?'e':'f')}))}));
  for(const arch of ['amd64','arm64']){
    fs.writeFileSync(path.join(dir,'TRIVY-linux-'+arch+'.json'),JSON.stringify({fixture:arch}));
    fs.writeFileSync(path.join(dir,'TRIVY-linux-'+arch+'.sarif'),JSON.stringify({version:'2.1.0',runs:[]}));
  }
  return{dir,env:{...process.env,RUNNER_TEMP:dir,IMAGE_REF:'ghcr.io/jiying2007/codex-review-service:7.6.2',
    IMAGE_DIGEST:digest,RELEASE_SHA:SHA}};
}
function run(f){
  return spawnSync(process.execPath,['-e',verifier],{cwd:f.dir,env:f.env,encoding:'utf8',timeout:12000});
}
test('private owner cannot invoke unsupported GitHub Artifact Attestations API',()=>{
  assert.equal((release.match(/if: \$\{\{ !github\.event\.repository\.private \}\}/g)||[]).length,2);
  assert.match(release,/Explain private publisher attestation capability/);
  assert.match(release,/digest-bound, not an independent identity signature/);
  assert.match(release,/Attest canonical OCI image/);
  assert.match(release,/Attest immutable release files/);
  assert.doesNotMatch(release,/continue-on-error:\s*true/);
});
test('valid multiarch BuildKit provenance and SBOM yields bounded evidence',t=>{
  const f=fixture(t),result=run(f);
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/Verified BuildKit provenance and SBOM/);
  const evidence=JSON.parse(fs.readFileSync(path.join(f.dir,'BUILD_EVIDENCE.json')));
  assert.equal(evidence.sourceSha,SHA);
  assert.equal(evidence.imageDigest,DIGEST);
  assert.deepEqual(evidence.platforms,['amd64','arm64']);
  assert.deepEqual(evidence.verifiedEvidencePlatforms,['linux/amd64','linux/arm64']);
  assert.equal(evidence.attestationType,'digest-bound-buildkit-not-signed-identity');
  assert.equal(evidence.signedReleaseAttestation,'must-be-verified-after-publication');
  assert.equal(evidence.vulnerabilityPolicy,'all-critical-and-fixable-high');
  assert.deepEqual(Object.keys(evidence.vulnerabilityReports),['linux/amd64','linux/arm64']);
  for(const report of Object.values(evidence.vulnerabilityReports)){
    assert.match(report.jsonSha256,/^[a-f0-9]{64}$/);
    assert.match(report.sarifSha256,/^[a-f0-9]{64}$/);
  }
  for(const key of ['ociIndexSha256','provenanceSha256','sbomSha256'])assert.match(evidence[key],/^[a-f0-9]{64}$/);
});
test('missing attestation for either platform fails closed',t=>{
  const index=manifests();index.manifests.pop();
  const f=fixture(t,{index}),result=run(f);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/Both platform-specific BuildKit provenance/);
  assert.equal(fs.existsSync(path.join(f.dir,'BUILD_EVIDENCE.json')),false);
});
test('missing SBOM or provenance fails closed',t=>{
  for(const name of ['sbom','provenance']){
    const input=name==='sbom'?{sbom:{}}:{provenance:{}};
    const f=fixture(t,input),r=run(f);
    assert.notEqual(r.status,0,name);
    assert.equal(fs.existsSync(path.join(f.dir,'BUILD_EVIDENCE.json')),false);
  }
});
test('invalid source SHA or image digest fails closed',t=>{
  const f=fixture(t),dir=f.dir;
  f.env.RELEASE_SHA='bad';
  assert.notEqual(run(f).status,0);
  f.env.RELEASE_SHA=SHA;f.env.IMAGE_DIGEST='sha256:null';
  assert.notEqual(run(f).status,0);
  assert.equal(fs.existsSync(path.join(dir,'BUILD_EVIDENCE.json')),false);
});
test('published release must attach evidence to all hashes and immutable assets',()=>{
  assert.match(release,/BUILD_EVIDENCE\.json compose\.release\.yaml CONSUMER_CI_RECEIPT\.json OCI_SCAN_TARGETS\.json TRIVY-linux-amd64\.json TRIVY-linux-arm64\.json TRIVY-linux-amd64\.sarif TRIVY-linux-arm64\.sarif > SHA256SUMS/);
  assert.match(release,/gh release create "\$RELEASE_TAG" "\$tgz" SBOM\.spdx\.json IMAGE_DIGEST\.txt BUILD_EVIDENCE\.json/);
  assert.match(release,/signedReleaseAttestation:'must-be-verified-after-publication'/);
  assert.match(release,/Require genuine same-SHA main CI Gate before immutable publication/);
  assert.match(release,/Block all Critical and fixable High findings on both platforms/);
});
test('manual release preserves frozen tags and routes older sources through explicit release-retry',()=>{
  assert.match(release,/\n  workflow_dispatch:/);
  assert.doesNotMatch(release,/\n  push:/);
  assert.match(release,/tag_sha=\$\(RELEASE_TAG="\$tag" node -e/);
  assert.match(release,/Version \$tag is already pinned to prior commit/);
  assert.match(release,/use explicit \/release-retry \$tag/);
  assert.match(release,/test "\$contract_version" = "\$version"/);
});

test('a top-level single-platform SLSA/SPDX cannot impersonate multiarch evidence',t=>{
  const f=fixture(t,{provenance:{SLSA:{buildType:'https://mobyproject.org/buildkit@v1'}},
    sbom:{SPDX:{SPDXID:'SPDXRef-DOCUMENT',spdxVersion:'SPDX-2.3'}}});
  const result=run(f);
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/linux\/amd64 SLSA=false SPDX=false/);
});
test('Buildx v1 platform-specific SLSA schema is recognized for both architectures',t=>{
  const provenance=Object.fromEntries(['amd64','arm64'].map(arch=>
    ['linux/'+arch,{SLSA:{buildDefinition:{buildType:'https://mobyproject.org/buildkit@v1'}}}]));
  const f=fixture(t,{provenance}),result=run(f);
  assert.equal(result.status,0,result.stderr);
});
test('losing either platform-specific provenance or SPDX blocks the release',t=>{
  for(const arch of ['amd64','arm64']){
    for(const kind of ['provenance','sbom']){
      const input={provenance:platformProvenance(),sbom:platformSBOM()};
      delete input[kind]['linux/'+arch];
      const f=fixture(t,input),result=run(f);
      assert.notEqual(result.status,0,arch+' '+kind);
      assert.match(result.stderr,new RegExp('linux/'+arch));
      assert.equal(fs.existsSync(path.join(f.dir,'BUILD_EVIDENCE.json')),false);
    }
  }
});
test('empty or malformed per-platform SLSA/SPDX is not a valid release receipt',t=>{
  for(const kind of ['provenance','sbom']){
    const input={provenance:platformProvenance(),sbom:platformSBOM()};
    input[kind]['linux/amd64']=kind==='provenance'?{SLSA:{}}:{SPDX:{spdxVersion:'SPDX-2.3'}};
    const f=fixture(t,input),result=run(f);
    assert.notEqual(result.status,0,kind);
    assert.match(result.stderr,/linux\/amd64/);
  }
});

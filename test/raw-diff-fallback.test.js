'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const{createRawTextDiff,MAX_TEXT_BYTES}=require('../src/raw-diff-fallback');
const{parseChangedLines}=require('../src/review');

test('raw text fallback creates exact changed-line hunks without retaining source outside the result',()=>{const result=createRawTextDiff({oldText:'one\ntwo\nthree\n',newText:'one\nTWO\nthree\nfour\n',maxDiffBytes:4096});assert.equal(result.status,'available');assert.match(result.diffText,/^-two$/m);assert.match(result.diffText,/^\+TWO$/m);assert.match(result.diffText,/^\+four$/m);const changed=parseChangedLines(result.diffText);assert.deepEqual(changed.old,[2]);assert.deepEqual(changed.new,[2,4]);});
test('raw text fallback fails closed for binary, unchanged, source-size and diff-size boundaries',()=>{assert.equal(createRawTextDiff({oldText:'a\0',newText:'b',maxDiffBytes:4096}).status,'not_text');assert.equal(createRawTextDiff({oldText:'same',newText:'same',maxDiffBytes:4096}).status,'no_hunks');assert.equal(createRawTextDiff({oldText:'a'.repeat(MAX_TEXT_BYTES+1),newText:'b',maxDiffBytes:4096}).status,'source_too_large');assert.equal(createRawTextDiff({oldText:'a\n',newText:`${'b'.repeat(128)}\n`,maxDiffBytes:8}).status,'diff_too_large');});

test('large source with a localized edit preserves absolute line anchors',()=>{
 const old=Array.from({length:12000},(_,i)=>'line '+i+'\n'),next=old.slice();next[8999]='modified\n';
 const result=createRawTextDiff({oldText:old.join(''),newText:next.join(''),maxDiffBytes:4096});
 assert.equal(result.status,'available');assert.deepEqual(parseChangedLines(result.diffText).old,[9000]);assert.deepEqual(parseChangedLines(result.diffText).new,[9000]);
});
test('newline-only edit is represented as a real changed line',()=>{
 const result=createRawTextDiff({oldText:'x\n',newText:'x',maxDiffBytes:4096});
 assert.equal(result.status,'available');assert.match(result.diffText,/No newline at end of file/);
});

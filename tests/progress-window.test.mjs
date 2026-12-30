import test from 'node:test';
import assert from 'node:assert/strict';
import windows from '../desktop/progress-window.cjs';
test('opening a minimized transfer restores it before showing and focusing',()=>{
  const calls=[];
  const window={isDestroyed:()=>false,isMinimized:()=>true,restore:()=>calls.push('restore'),show:()=>calls.push('show'),setAlwaysOnTop:value=>calls.push(`top:${value}`),moveTop:()=>calls.push('moveTop'),focus:()=>calls.push('focus')};
  windows.showProgress(window);assert.deepEqual(calls,['restore','show','top:true','moveTop','focus','top:false']);
});
test('cancel closes progress, but completion keeps its completion actions visible',()=>{
  let closed=0;const window={isDestroyed:()=>false,close:()=>closed++};
  assert.equal(windows.closeCancelledProgress(window,{status:'complete'}),false);
  assert.equal(windows.closeCancelledProgress(window,{status:'downloading'}),false);
  assert.equal(windows.closeCancelledProgress(window,{status:'cancelled'}),true);
  assert.equal(closed,1);
});
test('only unfinished downloads ask whether to minimize or cancel on window close',()=>{
  assert.equal(windows.needsCloseChoice({status:'downloading'}),true);
  assert.equal(windows.needsCloseChoice({status:'paused'}),true);
  assert.equal(windows.needsCloseChoice({status:'paused',needsReview:true}),false);
  assert.equal(windows.needsCloseChoice({status:'complete'}),false);
  assert.equal(windows.needsCloseChoice({status:'cancelled'}),false);
  assert.equal(windows.needsCloseChoice(null),false);
});
test('an unstarted confirmation cancels directly when its native close button is used',()=>{
  assert.equal(windows.shouldCancelReviewOnClose({status:'paused',needsReview:true}),true);
  assert.equal(windows.shouldCancelReviewOnClose({status:'downloading'}),false);
  assert.equal(windows.shouldCancelReviewOnClose(null),false);
});
test('background show never restores, raises or focuses the window',()=>{
  const calls=[];
  const window={isDestroyed:()=>false,isMinimized:()=>true,isVisible:()=>true,restore:()=>calls.push('restore'),show:()=>calls.push('show'),showInactive:()=>calls.push('showInactive'),setAlwaysOnTop:()=>calls.push('top'),moveTop:()=>calls.push('moveTop'),focus:()=>calls.push('focus')};
  windows.showProgress(window,{focus:false});
  assert.deepEqual(calls,[]);
});
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
test('hide details really hides the connections box in the progress window', async () => {
  // body.progress-window #connection-details { display:flex !important }
  // outranks the global [hidden] rule on specificity, so the box used
  // to stay in layout and peek at the bottom of the shrunken window.
  const css = await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'renderer', 'styles.css'), 'utf8');
  const flexRule = css.indexOf('body.progress-window #connection-details {');
  const hiddenRule = css.indexOf('body #connection-details[hidden]');
  assert.ok(flexRule >= 0, 'progress connections flex rule exists');
  assert.ok(hiddenRule > flexRule, 'hidden rule must come after the flex rule so it wins the cascade');
  assert.match(css.slice(hiddenRule, hiddenRule + 200), /display:\s*none\s*!important/);
});

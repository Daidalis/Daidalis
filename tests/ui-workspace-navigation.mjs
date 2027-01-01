import assert from 'node:assert/strict';
import {chromium} from 'playwright';

// Read-only acceptance check against an existing project with native jobs.
const base=process.env.DAIDALIS_ACCEPTANCE_URL||'http://127.0.0.1:'+(process.env.PORT||4317);
const browser=await chromium.launch({executablePath:process.env.DAIDALIS_CHROME_PATH||'/usr/bin/chromium'});
const page=await browser.newPage({viewport:{width:1440,height:900}});
const errors=[];
page.on('pageerror',e=>errors.push(e.message));
page.setDefaultTimeout(10000);
const loc=s=>page.locator(s);
const click=name=>loc('[data-action="'+name+'"]').first().click();
const tabs=()=>loc('#panel-tabs .panel-tab').allTextContents();
try{
 const data=await (await page.request.get(base+'/api/bootstrap')).json();
 const project=data.projects.find(p=>!process.env.PROJECT_ID||p.id===process.env.PROJECT_ID);
 assert.ok(project,'Select a project with model files and completed jobs');
 await page.goto(base+'/?project='+project.id);
 await loc('.project-title').filter({hasText:project.name}).waitFor();
 await click('toggle-overview');
 assert.deepEqual(await tabs(),['Threads','Library']);
 await click('open-library');
 await loc('.workbench-file-list').waitFor();
 assert.deepEqual(await loc('[data-workspace-action="section"]').allTextContents(),['文件','报告','资料与产物']);
 assert.equal(await loc('[data-action="toggle-overview"]').getAttribute('aria-expanded'),'true');
 await loc('[data-section="reports"]').click();
 await loc('[data-section="files"]').click();
 await click('toggle-models');
 await loc('.professional-workbench').waitFor();
 assert.deepEqual(await tabs(),['工作台','SysML 工程','作业记录']);
 assert.equal(await loc('.workbench-sections,[data-pm-action="job"]').count(),0);
 await click('open-model');
 await loc('.workbench-browser-tools').waitFor();
 const entry=loc('[data-workspace-action="model-project"]').first();
 if(await entry.count()){
   await entry.click();
   await loc('.document-viewer').waitFor();
   await loc('[data-workspace-action="browser"]').click();
 }
 await click('open-simulations');
 const jobs=loc('[data-workspace-action="job"]');
 await jobs.first().waitFor();
 assert.equal(await loc('.workbench-tab').count(),0);
 const ids=await jobs.evaluateAll(nodes=>nodes.map(n=>n.dataset.job));
 assert.equal(ids.length,new Set(ids).size);
 assert.equal(await loc('[data-action="toggle-models"]').getAttribute('aria-expanded'),'true');
 const rows=await (await page.request.get(base+'/api/projects/'+project.id+'/professional/jobs')).json();
 const history=rows.jobs||rows;
 assert.ok(history.every(j=>ids.includes(j.id)));
 const job=history.find(j=>j.operation==='simulate'&&j.status==='completed');
 assert.ok(job);
 await loc('[data-job="'+job.id+'"]').click();
 await loc('.pm-toolbar').filter({hasText:job.model.path.split('/').at(-1)}).waitFor();
 if(!job.model.path.endsWith('.scad'))await loc('[data-tab="simulation"][aria-selected=true]').waitFor();
 await click('toggle-overview');
 await click('open-library');
 await loc('.workbench-file-list').waitFor();
 assert.equal(await loc('.professional-workbench,.workbench-job-list,.workbench-model-projects').count(),0);
 const parts=job.model.path.split('/');
 for(let n=1;n<parts.length;n++){
   const folder=parts.slice(0,n).join('/');
   await loc('[data-workspace-action="folder"][data-path="'+folder+'"]').click();
 }
 await loc('[data-workspace-action="file"][data-path="'+job.model.path+'"]').click();
 if(/\.sysml$/i.test(job.model.path))await loc('.document-viewer').waitFor();
 else await loc('.pm-toolbar').filter({hasText:parts.at(-1)}).waitFor();
 assert.equal(await loc('[data-action="toggle-models"]').getAttribute('aria-expanded'),'true');
 await click('toggle-overview');
 await click('open-library');
 await loc('[data-workspace-action="file"][data-path="'+job.model.path+'"]').waitFor();
 assert.equal(await loc('.workbench-tab').count(),0);
 await page.setViewportSize({width:360,height:800});
 await click('toggle-models');
 await click('open-simulations');
 await jobs.first().waitFor();
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&document.querySelector('#panel-tabs').scrollWidth<=innerWidth));
 assert.deepEqual(errors,[]);
 console.log(project.name,ids.length,'jobs, navigation passed');
} catch(error){
 console.error(errors,await loc('#workspace-panel').innerText({timeout:1000}).then(t=>t.slice(0,450)).catch(()=>''));throw error;
} finally {await browser.close();}

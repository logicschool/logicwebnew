'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PGlite} = require('@electric-sql/pglite');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cheerio = require('cheerio');
const site = require('../server/services/site-content');
const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n45\n%%EOF\n');

test('published vacancies take on-page applications and closed vacancies refuse them', async t => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'logic-cv-required-'));
  const previousStorage = process.env.CV_STORAGE_DIR;
  process.env.CV_STORAGE_DIR = folder;
  t.after(() => {
    if (previousStorage === undefined) delete process.env.CV_STORAGE_DIR;
    else process.env.CV_STORAGE_DIR = previousStorage;
    fs.rmSync(folder, {recursive:true, force:true});
  });
  const store = new PGlite();
  const db = {
    query: (sql, args) => store.query(sql, args),
    get: async () => null,
    list: async () => (await store.query('SELECT id,data FROM website_content')).rows.map(r => ({...r.data,id:r.id}))
  };
  t.after(() => store.close());
  const migrations = path.join(__dirname, '../server/migrations');
  for (const name of fs.readdirSync(migrations).filter(n => n.endsWith('.sql')).sort()) {
    await store.exec(fs.readFileSync(path.join(migrations, name), 'utf8'));
  }
  const job = site.validate('careers', {title:'Accounts Tutor',description:'Teach commerce.',requirements:'• Teaching experience\r\n\n- Excel & reporting\n3. Explain <concepts>',image:'/uploads/poster.png',status:'published'});
  const draft = {...job,title:'Hidden vacancy',status:'draft'};
  await db.query('INSERT INTO website_content(id,data) VALUES ($1,$2),($3,$4)', ['open',job,'hidden',draft]);
  const $ = cheerio.load(fs.readFileSync(path.join(__dirname,'../careers.html'),'utf8'));
  await site.apply($,db,'/careers');
  assert.equal($('[data-job-application] input[name=jobId]').val(),'open');
  assert.equal($('[data-job-application]').length,1);
  assert.equal($('[data-job-application] input[type=file][name=cv][required]').length,1);
  assert.equal($('[data-job-application] input[name=portfolio][required]').length,0);
  assert.equal($('[data-site-grid] img').attr('src'),job.image);
  assert.deepEqual($('.job-requirements li').map((_, item) => $(item).text()).get(),
    ['Teaching experience', 'Excel & reporting', 'Explain <concepts>']);
  assert.equal($('.job-requirements').next('details.job-apply').length,1);
  assert.equal($('#career-enquiry form').length,1);

  const app = express();
  app.use(express.json());
  const deliveries = [];
  let crmEnabled = true;
  app.use('/api',require('../server/routes/forms')(db, {
    async syncLeadToCrm(kind, data) {
      deliveries.push({kind,data});
      if (data.name === 'Delivery Failure') throw Error('CRM unavailable');
      return {attempted: crmEnabled};
    }
  }));
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:'+server.address().port+'/api/job-application';
  const applicant = {jobId:'open',name:'Test Applicant',email:'applicant@example.invalid',phone:'1234567890',portfolio:'https://example.org/cv',message:'Available in Kochi'};
  const submit = (changes, {includeCV = true, accept = 'application/json'} = {}) => {
    const form = new FormData();
    for (const [key,value] of Object.entries({...applicant,...changes})) form.set(key,value);
    if (includeCV) form.set('cv', new Blob([pdf], {type:'application/pdf'}), 'CV.pdf');
    return fetch(endpoint,{method:'POST',headers:{Accept:accept},body:form});
  };
  const missingCV = await submit({}, {includeCV:false});
  assert.equal(missingCV.status,400);
  assert.match((await missingCV.json()).error,/upload your CV/i);
  const jsonOnly = await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(applicant)});
  assert.equal(jsonOnly.status,400);
  assert.match((await jsonOnly.json()).error,/upload your CV/i);
  const formOnly = await fetch(endpoint,{method:'POST',body:new URLSearchParams(applicant)});
  assert.equal(formOnly.status,400);
  assert.match(await formOnly.text(),/upload your CV/i);
  assert.equal((await db.query('SELECT id FROM contact_submissions')).rows.length,0);
  assert.equal(deliveries.length,0);
  assert.equal((await submit({portfolio:'invalid'})).status,400);
  assert.equal((await submit({jobId:'hidden'})).status,409);
  assert.equal((await submit({jobId:'missing'})).status,409);
  const [first, again] = await Promise.all([submit({}),submit({})]);
  assert.equal(first.status,200);
  assert.equal(again.status,200);
  assert.match((await first.json()).message,/Accounts Tutor/);
  const {rows} = await db.query('SELECT kind,data,crm_status FROM contact_submissions');
  assert.equal(rows.length,1);
  assert.equal(rows[0].data.position,job.title);
  assert.equal(rows[0].data.jobId,'open');
  assert.equal(rows[0].data.portfolio,applicant.portfolio);
  assert.equal(rows[0].crm_status,'synced');
  assert.equal(deliveries.length,1);
  assert.equal(deliveries[0].kind,'job-application');
  assert.equal(deliveries[0].data.position,'Accounts Tutor');
  assert.equal(deliveries[0].data.source,'Website Careers');
  assert.equal((await submit({name:'Delivery Failure'})).status,200);
  crmEnabled = false;
  assert.equal((await submit({name:'CRM Disabled'})).status,200);
  const statuses = await db.query('SELECT crm_status FROM contact_submissions');
  assert.deepEqual(statuses.rows.map(item => item.crm_status).sort(), ['disabled','failed','synced']);
  await db.query('UPDATE website_content SET data=$1 WHERE id=$2',[draft,'open']);
  const closed = await submit({}, {accept:'text/html'});
  assert.equal(closed.status,409);
  assert.match(await closed.text(),/This vacancy is closed/);
});

test('private job CV uploads, duplicate submissions, CMS downloads and deletion', async t => {
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'logic-cv-'));
  const crypto = require('node:crypto');
  const password = crypto.randomUUID();
  const previous = {...process.env};
  Object.assign(process.env, {
    NODE_ENV:'development', DEV_DATABASE:'pglite', DEV_DATABASE_DIR:path.join(folder, 'pg'),
    CV_STORAGE_DIR:path.join(folder, 'files'), PORT:'0', SESSION_SECRET:crypto.randomUUID(),
    PUBLIC_ORIGIN:'https://logic.example'
  });
  delete process.env.DATABASE_URL;
  delete process.env.PGHOST;
  const legacy = require('../server');
  const deliveries = [];
  t.mock.method(legacy, 'syncLeadToCrm', async (kind, data) => {
    deliveries.push({kind, data});
    return {attempted:true};
  });
  const {server, db} = await require('../server/app').start();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
    process.env = previous;
    fs.rmSync(folder, {recursive:true, force:true});
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const job = site.validate('careers', {title:'Marketing Staff',description:'Marketing',status:'published'});
  await db.put('website_content', 'job-one', job);
  const submit = (bytes, name = 'CV.pdf', type = 'application/pdf', jobId = 'job-one') => {
    const form = new FormData();
    const fields = {name:'Applicant', jobId, email:'test@example.org', phone:'9876543210'};
    for (const [key,value] of Object.entries(fields)) form.set(key,value);
    form.set('cv',new Blob([bytes],{type}),name);
    return fetch(base+'/api/job-application',{method:'POST',body:form});
  };
  assert.equal((await submit('invalid')).status,400);
  assert.equal((await submit(pdf,'wrong.png','image/png')).status,400);
  assert.equal((await submit(Buffer.alloc(5*1024*1024+1))).status,413);
  assert.equal((await submit(pdf,'CV.pdf','application/pdf','closed')).status,409);
  const attempts = await Promise.all([submit(pdf),submit(pdf)]);
  assert.deepEqual(attempts.map(r=>r.status),[200,200]);
  assert.equal(deliveries.length,1);
  assert.equal(fs.readdirSync(process.env.CV_STORAGE_DIR).length,1);
  const {data} = deliveries[0];
  assert.equal(data.position,'Marketing Staff');
  assert.match(data.cvUrl,/^https:\/\/logic\.example\/admin\/#cv=[a-f0-9-]{36}$/);
  const id = data.cvUrl.split('=')[1];
  const url = base+'/api/admin/leads/'+id+'/cv';
  assert.equal((await fetch(url)).status,401);
  await db.query('INSERT INTO admin_users(username,password_hash) VALUES($1,$2)', ['qa',await require('bcryptjs').hash(password,4)]);
  const login = await fetch(base+'/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'qa',password})});
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = {cookie, 'X-CSRF-Token':(await login.json()).csrfToken};
  const result = await fetch(url,{headers});
  assert.equal(result.status,200);
  assert.match(result.headers.get('cache-control'),/no-store/);
  assert.match(result.headers.get('content-disposition'),/^attachment;.*\.pdf/);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()),pdf);
  for (const format of ['png','jpeg']) {
    const bytes = await require('sharp')({create:{width:24,height:24,channels:3,background:'white'}}).toFormat(format).toBuffer();
    assert.equal((await submit(bytes,'CV.'+format,'image/'+format)).status,200);
  }
  assert.equal(deliveries.length,3);
  assert.equal((await submit('', '', 'application/octet-stream')).status,400);
  assert.equal(deliveries.length,3);
  assert.equal((await fetch(base+'/api/admin/leads',{method:'DELETE',headers})).status,200);
  assert.equal((await fetch(url,{headers})).status,404);
  assert.deepEqual(fs.readdirSync(process.env.CV_STORAGE_DIR),[]);
});

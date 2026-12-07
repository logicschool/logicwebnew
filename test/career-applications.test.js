'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PGlite} = require('@electric-sql/pglite');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cheerio = require('cheerio');
const site = require('../server/services/site-content');

test('published vacancies take on-page applications and closed vacancies refuse them', async t => {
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
  const submit = changes => fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...applicant,...changes})});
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
  const closed = await fetch(endpoint,{method:'POST',body:new URLSearchParams(applicant)});
  assert.equal(closed.status,409);
  assert.match(await closed.text(),/This vacancy is closed/);
});

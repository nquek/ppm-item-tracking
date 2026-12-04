'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '.env.local') });

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const DATABASE_URL = process.env.DATABASE_URL;
const INDEX_HTML = path.join(__dirname, 'public', 'index.html');
const pool = DATABASE_URL
  ? new Pool({ connectionString: DATABASE_URL, max: 5, connectionTimeoutMillis: 10000 })
  : null;

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function requireDatabase() {
  if (!pool) throw new AppError(503, 'The app is missing its DATABASE_URL setting.');
  return pool;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_384) throw new AppError(413, 'Request is too large.');
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new AppError(400, 'The request body is not valid JSON.');
  }
}

function positiveInteger(value, label) {
  if (!/^\d+$/.test(String(value ?? '').trim())) {
    throw new AppError(400, `${label} must be a positive whole number.`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new AppError(400, `${label} must be a positive whole number.`);
  }
  return n;
}

async function getEmployees() {
  const db = requireDatabase();
  const result = await db.query(
    `SELECT employeeid, employeename, role
       FROM ppm.employee
      WHERE role = $1
      ORDER BY employeename`,
    ['Shop-Floor Operator'],
  );
  return result.rows;
}

async function findProductionItem(client, mode, value) {
  let result;
  if (mode === 'barcode') {
    const barcode = String(value || '').trim();
    if (!barcode) throw new AppError(400, 'Enter or scan a barcode first.');
    result = await client.query(
      `SELECT pi.productionitemid, pi.barcode, pi.productionorderid,
              po.quantityplanned, po.orderstatus, po.routingid,
              r.revisionno, r.routingstatus,
              i.itemid, i.itemcode, i.itemname, i.baseunitofmeasure,
              it.typecode, it.typename
         FROM ppm.production_item pi
         JOIN ppm.production_order po ON po.productionorderid = pi.productionorderid
         JOIN ppm.routing r ON r.routingid = po.routingid
         JOIN ppm.item i ON i.itemid = r.itemid
         JOIN ppm.item_type it ON it.itemtypeid = i.itemtypeid
        WHERE pi.barcode = $1
        LIMIT 1`,
      [barcode],
    );
  } else if (mode === 'id') {
    const productionItemId = positiveInteger(value, 'Item ID');
    result = await client.query(
      `SELECT pi.productionitemid, pi.barcode, pi.productionorderid,
              po.quantityplanned, po.orderstatus, po.routingid,
              r.revisionno, r.routingstatus,
              i.itemid, i.itemcode, i.itemname, i.baseunitofmeasure,
              it.typecode, it.typename
         FROM ppm.production_item pi
         JOIN ppm.production_order po ON po.productionorderid = pi.productionorderid
         JOIN ppm.routing r ON r.routingid = po.routingid
         JOIN ppm.item i ON i.itemid = r.itemid
         JOIN ppm.item_type it ON it.itemtypeid = i.itemtypeid
        WHERE pi.productionitemid = $1
        LIMIT 1`,
      [productionItemId],
    );
  } else {
    throw new AppError(400, 'Choose barcode or item ID lookup.');
  }
  if (!result.rowCount) throw new AppError(404, 'No production item matched that barcode or item ID.');
  return result.rows[0];
}

async function loadRoutingSteps(client, routingId) {
  const result = await client.query(
    `SELECT rs.routingstepid, rs.sequenceno, rs.requiresinspection,
            o.operationname, o.description
       FROM ppm.routing_step rs
       JOIN ppm.operation o ON o.operationid = rs.operationid
      WHERE rs.routingid = $1
      ORDER BY rs.sequenceno`,
    [routingId],
  );
  return result.rows;
}

async function loadActivities(client, productionItemId, lockRows = false) {
  return client.query(
    `SELECT oa.activityid, oa.productionitemid, oa.routingstepid,
            oa.employeeid, oa.attemptno, oa.starttime, oa.endtime,
            oa.activitystatus, oa.reworkauthorizationid,
            e.employeename
       FROM ppm.operation_activity oa
       JOIN ppm.employee e ON e.employeeid = oa.employeeid
      WHERE oa.productionitemid = $1
      ORDER BY oa.attemptno, oa.starttime
      ${lockRows ? 'FOR UPDATE OF oa' : ''}`,
    [productionItemId],
  );
}

function applyStepState(steps, activities) {
  const attemptOne = activities.filter((a) => Number(a.attemptno) === 1);
  const activityByStep = new Map(attemptOne.map((a) => [String(a.routingstepid), a]));
  const active = attemptOne.filter((a) => !a.endtime && a.activitystatus === 'In Progress');
  if (active.length > 1) {
    throw new AppError(409, 'More than one operation is active for this item. Ask a supervisor to review it.');
  }

  const statefulSteps = steps.map((step) => {
    const activity = activityByStep.get(String(step.routingstepid));
    let state = 'Not started';
    if (activity) {
      if (activity.endtime && ['Finished', 'Completed'].includes(activity.activitystatus)) {
        state = 'Finished';
      } else if (!activity.endtime && activity.activitystatus === 'In Progress') {
        state = 'In progress';
      } else {
        state = 'Needs review';
      }
    }
    return { ...step, state, activity: activity || null };
  });

  const activeStep = statefulSteps.find((step) => step.state === 'In progress');
  const currentStep = activeStep || statefulSteps.find((step) => step.state !== 'Finished') || null;
  return { steps: statefulSteps, currentStep };
}

async function loadCustomerOrders(client, productionOrderId, itemId) {
  const result = await client.query(
    `SELECT so.salesorderid, so.customername,
            sol.salesorderlineid, sol.itemid,
            pa.allocatedquantity
       FROM ppm.production_allocation pa
       JOIN ppm.sales_order_line sol ON sol.salesorderlineid = pa.salesorderlineid
       JOIN ppm.sales_order so ON so.salesorderid = sol.salesorderid
      WHERE pa.productionorderid = $1
      ORDER BY so.salesorderid, sol.salesorderlineid`,
    [productionOrderId],
  );
  const mismatched = result.rows.find((row) => Number(row.itemid) !== Number(itemId));
  if (mismatched) {
    throw new AppError(409, 'A production allocation does not match this routed item. Ask a planner to review the order.');
  }
  const orders = new Map();
  for (const row of result.rows) {
    const key = String(row.salesorderid);
    const existing = orders.get(key) || {
      salesorderid: Number(row.salesorderid),
      customername: row.customername,
      allocatedquantity: 0,
    };
    existing.allocatedquantity += Number(row.allocatedquantity);
    orders.set(key, existing);
  }
  return [...orders.values()];
}

async function getItemView(client, item, includeActivities = true) {
  const [steps, activitiesResult, customerOrders] = await Promise.all([
    loadRoutingSteps(client, item.routingid),
    includeActivities ? loadActivities(client, item.productionitemid) : Promise.resolve({ rows: [] }),
    loadCustomerOrders(client, item.productionorderid, item.itemid),
  ]);
  const state = applyStepState(steps, activitiesResult.rows);
  return {
    productionItem: {
      productionitemid: Number(item.productionitemid),
      barcode: item.barcode,
    },
    product: {
      itemid: Number(item.itemid),
      itemcode: item.itemcode,
      itemname: item.itemname,
      itemtypecode: item.typecode,
      itemtypename: item.typename,
      baseunitofmeasure: item.baseunitofmeasure,
    },
    productionOrder: {
      productionorderid: Number(item.productionorderid),
      orderlabel: `PO2-${item.productionorderid}`,
      quantityplanned: Number(item.quantityplanned),
      orderstatus: item.orderstatus,
    },
    customerOrders: customerOrders.map((order) => ({
      ...order,
      orderlabel: `SO2-${order.salesorderid}`,
    })),
    routing: {
      routingid: Number(item.routingid),
      revisionno: Number(item.revisionno),
      routingstatus: item.routingstatus,
    },
    activities: activitiesResult.rows,
    steps: state.steps,
    currentStepId: state.currentStep ? Number(state.currentStep.routingstepid) : null,
  };
}

async function lookupItem(mode, value) {
  const db = requireDatabase();
  const client = await db.connect();
  try {
    const item = await findProductionItem(client, mode, value);
    return await getItemView(client, item);
  } finally {
    client.release();
  }
}

async function getOrderAndItemForUpdate(client, productionItemId) {
  const result = await client.query(
    `SELECT pi.productionitemid, pi.barcode, pi.productionorderid,
            po.quantityplanned, po.orderstatus, po.routingid,
            r.revisionno, r.routingstatus,
            i.itemid, i.itemcode, i.itemname, i.baseunitofmeasure,
            it.typecode, it.typename
       FROM ppm.production_item pi
       JOIN ppm.production_order po ON po.productionorderid = pi.productionorderid
       JOIN ppm.routing r ON r.routingid = po.routingid
       JOIN ppm.item i ON i.itemid = r.itemid
       JOIN ppm.item_type it ON it.itemtypeid = i.itemtypeid
      WHERE pi.productionitemid = $1
      FOR UPDATE OF pi, po`,
    [productionItemId],
  );
  if (!result.rowCount) throw new AppError(404, 'Production item was not found. Nothing was saved.');
  return result.rows[0];
}

async function requireOperator(client, employeeId) {
  const id = positiveInteger(employeeId, 'Employee');
  const result = await client.query(
    `SELECT employeeid, employeename, role
       FROM ppm.employee
      WHERE employeeid = $1`,
    [id],
  );
  const employee = result.rows[0];
  if (!employee || employee.role !== 'Shop-Floor Operator') {
    throw new AppError(400, 'Choose an active shop-floor operator. Nothing was saved.');
  }
  return employee;
}

function assertOrderCanStart(orderStatus) {
  const status = String(orderStatus || '').trim().toLowerCase();
  if (!['planned', 'released', 'in progress'].includes(status)) {
    throw new AppError(409, `This production order is ${orderStatus || 'missing a status'} and cannot be started. Nothing was saved.`);
  }
}

async function startOperation(input) {
  const productionItemId = positiveInteger(input.productionItemId, 'Production item ID');
  const routingStepId = positiveInteger(input.routingStepId, 'Routing step');
  const db = requireDatabase();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const item = await getOrderAndItemForUpdate(client, productionItemId);
    const employee = await requireOperator(client, input.employeeId);
    assertOrderCanStart(item.orderstatus);

    const steps = await loadRoutingSteps(client, item.routingid);
    const activitiesResult = await loadActivities(client, productionItemId, true);
    const state = applyStepState(steps, activitiesResult.rows);
    if (!state.currentStep) throw new AppError(409, 'All routing steps are already finished. Nothing was saved.');
    if (Number(state.currentStep.routingstepid) !== routingStepId) {
      throw new AppError(409, `Step ${state.currentStep.sequenceno} is the current eligible step. Earlier steps cannot be skipped. Nothing was saved.`);
    }
    if (state.currentStep.state === 'In progress') {
      throw new AppError(409, 'This operation is already in progress. Nothing was saved.');
    }
    if (state.currentStep.state === 'Finished') {
      throw new AppError(409, 'This operation is already finished. Nothing was saved.');
    }
    if (state.currentStep.state === 'Needs review') {
      throw new AppError(409, 'This operation has an inconsistent activity record. Ask a supervisor to review it. Nothing was saved.');
    }

    const inserted = await client.query(
      `INSERT INTO ppm.operation_activity
          (productionitemid, routingstepid, employeeid, reworkauthorizationid,
           attemptno, starttime, endtime, activitystatus)
       VALUES ($1, $2, $3, NULL, 1, NOW(), NULL, 'In Progress')
       RETURNING activityid, productionitemid, routingstepid, employeeid,
                 attemptno, starttime, endtime, activitystatus`,
      [productionItemId, routingStepId, employee.employeeid],
    );

    // The MVP transitions an order to In Progress on its first started unit.
    if (['planned', 'released'].includes(String(item.orderstatus).trim().toLowerCase())) {
      await client.query(
        `UPDATE ppm.production_order
            SET orderstatus = 'In Progress'
          WHERE productionorderid = $1`,
        [item.productionorderid],
      );
    }

    await client.query('COMMIT');
    return { activity: inserted.rows[0], employee };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    if (error.code === '23505') {
      throw new AppError(409, 'An activity already exists for this item and step. Nothing was saved.');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function finishOperation(input) {
  const activityId = positiveInteger(input.activityId, 'Activity ID');
  const employeeId = positiveInteger(input.employeeId, 'Employee');
  const db = requireDatabase();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Read the item key first, then acquire locks in the same item-before-activity
    // order used by Start. Re-read the activity under lock before changing it.
    const initial = await client.query(
      `SELECT productionitemid FROM ppm.operation_activity WHERE activityid = $1`,
      [activityId],
    );
    if (!initial.rowCount) throw new AppError(404, 'Activity was not found. Nothing was saved.');
    const item = await getOrderAndItemForUpdate(client, initial.rows[0].productionitemid);
    const employee = await requireOperator(client, employeeId);
    const locked = await client.query(
      `SELECT oa.activityid, oa.productionitemid, oa.routingstepid, oa.employeeid,
              oa.attemptno, oa.starttime, oa.endtime, oa.activitystatus,
              e.employeename AS activityemployeename
         FROM ppm.operation_activity oa
         JOIN ppm.employee e ON e.employeeid = oa.employeeid
        WHERE oa.activityid = $1
        FOR UPDATE OF oa`,
      [activityId],
    );
    const activity = locked.rows[0];
    if (!activity) throw new AppError(404, 'Activity was not found. Nothing was saved.');
    if (Number(activity.employeeid) !== Number(employee.employeeid)) {
      throw new AppError(403, `This activity was started by ${activity.activityemployeename}. Select the same operator to finish it. Nothing was saved.`);
    }
    if (activity.endtime || activity.activitystatus !== 'In Progress') {
      throw new AppError(409, 'This activity is already finished or is not active. Nothing was saved.');
    }

    const steps = await loadRoutingSteps(client, item.routingid);
    const activitiesResult = await loadActivities(client, item.productionitemid, true);
    const state = applyStepState(steps, activitiesResult.rows);
    if (!state.currentStep || Number(state.currentStep.routingstepid) !== Number(activity.routingstepid)) {
      throw new AppError(409, 'This is no longer the current operation. Nothing was saved.');
    }

    const updated = await client.query(
      `UPDATE ppm.operation_activity
          SET endtime = NOW(), activitystatus = 'Finished'
        WHERE activityid = $1 AND endtime IS NULL
       RETURNING activityid, productionitemid, routingstepid, employeeid,
                 attemptno, starttime, endtime, activitystatus`,
      [activityId],
    );
    if (!updated.rowCount) throw new AppError(409, 'The activity changed before it could be finished. Nothing was saved.');
    await client.query('COMMIT');
    return { activity: updated.rows[0], employee };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

function decodePath(url) {
  try { return decodeURIComponent(url); } catch { throw new AppError(400, 'Invalid URL encoding.'); }
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodePath(requestUrl.pathname);
  try {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(INDEX_HTML);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      });
      return res.end(html);
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, databaseConfigured: Boolean(pool) });
    }
    if (req.method === 'GET' && pathname === '/api/employees') {
      return sendJson(res, 200, await getEmployees());
    }
    if (req.method === 'GET' && pathname === '/api/items') {
      const mode = requestUrl.searchParams.get('mode');
      const value = requestUrl.searchParams.get('value');
      return sendJson(res, 200, await lookupItem(mode, value));
    }
    if (req.method === 'POST' && pathname === '/api/activities/start') {
      const input = await readJson(req);
      const result = await startOperation(input);
      return sendJson(res, 201, result);
    }
    if (req.method === 'POST' && pathname === '/api/activities/finish') {
      const input = await readJson(req);
      const result = await finishOperation(input);
      return sendJson(res, 200, result);
    }
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'API route not found.' });
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (error) {
    if (error instanceof AppError) return sendJson(res, error.status, { error: error.message });
    console.error('Request failed:', error);
    return sendJson(res, 500, { error: 'The request could not be completed. Check the app logs for details.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`PPM Item Tracking listening on ${HOST}:${PORT}`);
});

process.on('SIGTERM', async () => {
  server.close(async () => {
    if (pool) await pool.end();
    process.exit(0);
  });
});

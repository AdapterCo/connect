const router = require('express').Router();
const { prisma } = require('../config/database');
const auth = require('../middleware/authMiddleware');
const { checkCompanyActive } = require('../middleware/planMiddleware');
const { requireRoles } = require('../middleware/rbacMiddleware');
const audit = require('../middleware/auditMiddleware');
const { CatalogError, parseText, storeDetails, respond } = require('../services/attendanceCatalogService');

router.use(auth, checkCompanyActive, requireRoles('admin', 'supervisor'));

const wrap = handler => async (req, res) => {
  try {
    return await handler(req, res);
  } catch (error) {
    if (error instanceof CatalogError) return res.status(400).json({ error: error.message });
    console.error('[Attendance catalog]', error.code || error.name);
    return res.status(500).json({ error: 'Não foi possível concluir a operação do catálogo.' });
  }
};

const scope = req => ({ company_id: req.user.company_id });
const fields = { is_active: true, products: true, store: true, updated_at: true };
const blank = { is_active: false, products: [], store: { address: '', hours: '', payments: '' }, updated_at: null };

router.get('/', wrap(async (req, res) => {
  res.json(await prisma.attendanceCatalog.findUnique({ where: scope(req), select: fields }) || blank);
}));

router.post('/preview', wrap(async (req, res) => {
  res.json({ products: parseText(req.body.text) });
}));

router.post('/test', wrap(async (req, res) => {
  const question = req.body.question;
  if (typeof question !== 'string' || !question.trim() || question.length > 500) throw new CatalogError('Informe uma pergunta de até 500 caracteres.');
  const catalog = await prisma.attendanceCatalog.findUnique({ where: scope(req), select: fields });
  res.json({ reply: catalog ? respond({ ...catalog, is_active: true }, question) : null });
}));

router.put('/', audit('attendance_catalog', 'publish', { includeBody: false }), wrap(async (req, res) => {
  const { text, store, is_active: active } = req.body;
  if (typeof active !== 'boolean') throw new CatalogError('Informe se o catálogo ficará ativo.');
  const data = { is_active: active, store: storeDetails(store) };
  if (text !== undefined) data.products = parseText(text);
  const existing = await prisma.attendanceCatalog.findUnique({ where: scope(req), select: fields });
  if (active && !(data.products || existing?.products)?.length && !Object.values(data.store).some(Boolean)) {
    throw new CatalogError('Importe um catálogo ou preencha pelo menos um dado da loja para ativar.');
  }
  const catalog = await prisma.attendanceCatalog.upsert({
    where: scope(req),
    create: { ...scope(req), products: [], ...data },
    update: data,
    select: fields,
  });
  res.json(catalog);
}));

module.exports = router;

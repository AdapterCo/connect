const express = require('express');
const instanceController = require('../controllers/instanceController');
const authenticateToken = require('../middleware/authMiddleware');
const { checkCompanyActive, checkInstanceLimit } = require('../middleware/planMiddleware');
const audit = require('../middleware/auditMiddleware');
const { requireRoles } = require('../middleware/rbacMiddleware');

const router = express.Router();
const managers = requireRoles('admin', 'supervisor');
const history = method => async (req, res) => {
  try {
    const recovery = require('../services/whatsappExportRecovery');
    const result = method === 'preview'
      ? await recovery.preview(req.user.company_id, req.params.id, req.body)
      : await recovery.apply(req.user.company_id, req.params.id, req.user, req.body);
    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('[WhatsApp history recovery]', error.code || error.name);
    res.status(500).json({ error: 'Não foi possível concluir a recuperação do histórico.' });
  }
};

router.get('/', authenticateToken, checkCompanyActive, instanceController.getInstances);
router.post('/', authenticateToken, checkCompanyActive, managers, checkInstanceLimit, audit('instance', 'create'), instanceController.createInstance);
router.post('/:id/connect', authenticateToken, checkCompanyActive, managers, audit('instance', 'connect'), instanceController.connectInstance);
router.post('/:id/disconnect', authenticateToken, checkCompanyActive, managers, audit('instance', 'disconnect'), instanceController.disconnectInstance);
router.post('/:id/recover-history/preview', authenticateToken, checkCompanyActive, managers, history('preview'));
router.post('/:id/recover-history/import', authenticateToken, checkCompanyActive, managers, history('import'));
router.patch('/:id/assign', authenticateToken, checkCompanyActive, managers, audit('instance', 'assign_user'), instanceController.assignInstance);
router.delete('/:id', authenticateToken, checkCompanyActive, requireRoles('admin'), audit('instance', 'delete'), instanceController.deleteInstance);

module.exports = router;

const { prisma } = require('../config/database');

async function getPlanInfo(req, res) {
  try {
    const companyId = req.user.company_id;

    const company = await prisma.company.findUnique({
      where: { id: companyId },
      include: {
        plan_relation: true,
        _count: {
          select: {
            // Removidos com historico nao ocupam vaga: mesma regra do cadastro.
            users: { where: { role: { not: require('../models/User').REMOVED_ROLE } } },
            instances: { where: { status: { not: 'archived' } } },
            chats: true,
            product_models: true
          }
        }
      }
    });

    if (!company) {
      return res.status(404).json({ error: 'Empresa não encontrada.' });
    }

    const isExpired = company.expires_at && new Date(company.expires_at) < new Date();

    res.json({
      plan: {
        name: company.plan_relation?.name || company.plan,
        max_instances: company.max_instances,
        max_users: company.max_users,
        max_products: company.max_products,
        price: company.plan_relation?.price || 0
      },
      usage: {
        users: company._count.users,
        instances: company._count.instances,
        products: company._count.product_models,
        chats: company._count.chats
      },
      is_active: company.is_active && !isExpired,
      expires_at: company.expires_at
    });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao buscar informações do plano.' });
  }
}

module.exports = { getPlanInfo };

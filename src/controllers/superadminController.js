const { prisma } = require('../config/database');
const bcrypt = require('bcryptjs');
const { encrypt } = require('../utils/crypto');
const { passwordError, normalizeEmail } = require('../middleware/validationMiddleware');

const LIMITS_ERROR = 'Limites devem ser números inteiros entre 1 e 10000.';

// Le os limites enviados; null quando algum valor e invalido.
function parseLimits(input) {
  const limits = {};
  for (const [field, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1 || value > 10000) return null;
    limits[field] = value;
  }
  return limits;
}

async function listCompanies(req, res) {
  try {
    const companies = await prisma.company.findMany({
      include: {
        plan_relation: true,
        _count: {
          select: {
            users: { where: { role: { not: require('../models/User').REMOVED_ROLE } } },
            instances: { where: { status: { not: 'archived' } } },
            chats: true,
            products: true
          }
        }
      },
      orderBy: { created_at: 'desc' }
    });
    res.json(companies);
  } catch (error) {
    res.status(500).json({ error: 'Erro ao listar empresas.' });
  }
}

async function getCompany(req, res) {
  try {
    const company = await prisma.company.findUnique({
      where: { id: req.params.id },
      include: {
        plan_relation: true,
        users: { select: { id: true, name: true, username: true, role: true, status: true } },
        instances: true,
        _count: { select: { chats: true } }
      }
    });
    if (!company) {
      return res.status(404).json({ error: 'Empresa não encontrada.' });
    }
    res.json(company);
  } catch (error) {
    res.status(500).json({ error: 'Erro ao buscar empresa.' });
  }
}

async function createCompany(req, res) {
  try {
    const { name, plan_id, admin_name, admin_password } = req.body;

    if (!name || !req.body.slug || !plan_id || !admin_name || !req.body.admin_username || !admin_password) {
      return res.status(400).json({ error: 'Campos obrigatórios: name, slug, plan_id, admin_name, admin_username, admin_password' });
    }

    // Mesmas regras do cadastro publico; o login normaliza o usuario para minusculas.
    const slug = String(req.body.slug).trim().toLowerCase();
    const admin_username = String(req.body.admin_username).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(slug)) {
      return res.status(400).json({ error: 'Slug deve conter apenas letras minúsculas, números e hífens.' });
    }
    if (!/^[a-z0-9_]{3,50}$/.test(admin_username)) {
      return res.status(400).json({ error: 'Username do admin deve ter 3 a 50 letras, números ou underscore.' });
    }
    const invalidPassword = passwordError(admin_password, 'Senha do admin');
    if (invalidPassword) {
      return res.status(400).json({ error: invalidPassword });
    }

    const existingSlug = await prisma.company.findUnique({ where: { slug } });
    if (existingSlug) {
      return res.status(400).json({ error: 'Slug já está em uso.' });
    }

    const { email: adminEmail, error: emailError } = normalizeEmail(req.body.admin_email);
    if (emailError) {
      return res.status(400).json({ error: emailError });
    }
    if (adminEmail && await prisma.user.findFirst({ where: { email: adminEmail }, select: { id: true } })) {
      return res.status(400).json({ error: 'Este e-mail já está em uso.' });
    }

    const existingUser = await prisma.user.findUnique({ where: { username: admin_username } });
    if (existingUser) {
      return res.status(400).json({ error: 'Username já está em uso.' });
    }

    const plan = await prisma.plan.findUnique({ where: { id: plan_id } });
    if (!plan || !plan.is_active || plan.price <= 0) {
      return res.status(400).json({ error: 'Plano inválido ou indisponível.' });
    }
    const maxInstances = plan.max_instances;
    const maxUsers = plan.max_users;
    const maxProducts = plan.max_products;

    const hashedPassword = await bcrypt.hash(admin_password, 10);

    const suffix = require('crypto').randomBytes(4).toString('hex');
    const companyId = 'comp_' + Date.now() + '_' + suffix;
    const userId = 'usr_' + Date.now() + '_' + suffix;
    const instanceId = 'inst_' + Date.now() + '_' + suffix;

    const result = await prisma.$transaction(async (tx) => {
      const company = await tx.company.create({
        data: {
          id: companyId,
          name,
          slug,
          plan: plan.name,
          plan_id: plan.id,
          max_instances: maxInstances,
          max_users: maxUsers,
          max_products: maxProducts,
          is_active: true
        }
      });

      await tx.settings.create({
        data: {
          company_id: companyId,
          ai_enabled: false,
          ai_provider: 'mock',
          gemini_key: encrypt(''),
          openai_key: encrypt(''),
          grok_key: encrypt(''),
          gemini_model: 'gemini-2.5-flash',
          openai_model: 'gpt-4o-mini',
          grok_model: 'llama-3.3-70b-versatile',
          system_prompt: 'Você é um assistente virtual de atendimento. Seja cordial e ajude o cliente.'
        }
      });

      await tx.user.create({
        data: {
          id: userId,
          name: admin_name,
          username: admin_username,
          email: adminEmail,
          password: hashedPassword,
          role: 'admin',
          status: 'offline',
          company_id: companyId
        }
      });

      await tx.instance.create({
        data: {
          id: instanceId,
          name: 'Número Principal',
          status: 'disconnected',
          company_id: companyId
        }
      });

      return company;
    });

    res.status(201).json({ success: true, company: result });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao criar empresa: ' + error.message });
  }
}

async function updateCompany(req, res) {
  try {
    const { name, plan_id, max_instances, max_users, max_products, is_active, expires_at } = req.body;
    
    const company = await prisma.company.findUnique({ where: { id: req.params.id } });
    if (!company) {
      return res.status(404).json({ error: 'Empresa não encontrada.' });
    }

    const plan = plan_id ? await prisma.plan.findUnique({ where: { id: plan_id } }) : null;

    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (plan_id !== undefined) {
      updateData.plan_id = plan_id;
      updateData.plan = plan?.name || company.plan;
      if (plan) {
        updateData.max_instances = plan.max_instances;
        updateData.max_users = plan.max_users;
        updateData.max_products = plan.max_products;
      }
    }
    if (!plan_id) {
      const limits = parseLimits({ max_instances, max_users, max_products });
      if (!limits) return res.status(400).json({ error: LIMITS_ERROR });
      Object.assign(updateData, limits);
    }
    if (is_active !== undefined) updateData.is_active = is_active;
    if (expires_at !== undefined) updateData.expires_at = expires_at ? new Date(expires_at) : null;

    const updated = await prisma.company.update({
      where: { id: req.params.id },
      data: updateData
    });

    require('../config/socket').disconnectCompany(company.id);
    if (!require('../services/accessService').companyActive(updated)) {
      const whatsapp = require('../services/whatsappService');
      for (const [id, conn] of Object.entries(whatsapp.getActiveConnections())) if (conn.companyId === company.id) await whatsapp.stopWhatsAppInstance(id, false);
    }
    res.json({ success: true, company: updated });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao atualizar empresa.' });
  }
}

async function deleteCompany(req, res) {
  try {
    const company = await prisma.company.findUnique({ where: { id: req.params.id } });
    if (!company) {
      return res.status(404).json({ error: 'Empresa não encontrada.' });
    }

    require('../config/socket').disconnectCompany(company.id);
    const instances = await prisma.instance.findMany({ where: { company_id: company.id } });
    const whatsapp = require('../services/whatsappService');
    for (const instance of instances) await whatsapp.stopWhatsAppInstance(instance.id, true);
    const [media, schedules] = await Promise.all([prisma.message.findMany({ where: { chat: { company_id: company.id } }, select: { media_url: true } }), prisma.scheduledMessage.findMany({ where: { company_id: company.id }, select: { media_url: true } })]);
    await prisma.$transaction(async tx => {
      await require('../services/mediaCleanupService').enqueue(tx, [...media, ...schedules].map(m => m.media_url));
      await tx.company.delete({ where: { id: company.id } });
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao excluir empresa.' });
  }
}

async function listPlans(req, res) {
  try {
    const plans = await prisma.plan.findMany({
      orderBy: { price: 'asc' }
    });
    res.json(plans);
  } catch (error) {
    res.status(500).json({ error: 'Erro ao listar planos.' });
  }
}

async function createPlan(req, res) {
  try {
    const { name, max_instances, max_users, max_products, price } = req.body;
    
    if (!name) {
      return res.status(400).json({ error: 'Nome do plano é obrigatório.' });
    }

    if (!price || Number(price) <= 0) {
      return res.status(400).json({ error: 'Valor do plano deve ser maior que zero.' });
    }

    const existing = await prisma.plan.findUnique({ where: { name } });
    if (existing) {
      return res.status(400).json({ error: 'Plano com este nome já existe.' });
    }

    const plan = await prisma.plan.create({
      data: {
        name,
        max_instances: max_instances || 1,
        max_users: max_users || 2,
        max_products: max_products || 30,
        price
      }
    });

    res.status(201).json({ success: true, plan });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao criar plano.' });
  }
}

async function updatePlan(req, res) {
  try {
    const { name, max_instances, max_users, max_products, price, is_active, apply_to_companies } = req.body;

    const plan = await prisma.plan.findUnique({ where: { id: req.params.id } });
    if (!plan) {
      return res.status(404).json({ error: 'Plano não encontrado.' });
    }

    if (price !== undefined && Number(price) <= 0) {
      return res.status(400).json({ error: 'Valor do plano deve ser maior que zero.' });
    }

    const limits = parseLimits({ max_instances, max_users, max_products });
    if (!limits) return res.status(400).json({ error: LIMITS_ERROR });

    const updateData = { ...limits };
    if (name !== undefined) updateData.name = name;
    if (price !== undefined) updateData.price = price;
    if (is_active !== undefined) updateData.is_active = is_active;

    const updated = await prisma.plan.update({
      where: { id: req.params.id },
      data: updateData
    });

    // As empresas guardam uma copia dos limites; so mudam quando pedido.
    let companiesUpdated = 0;
    if (apply_to_companies === true) {
      const result = await prisma.company.updateMany({
        where: { plan_id: plan.id },
        data: { max_instances: updated.max_instances, max_users: updated.max_users, max_products: updated.max_products }
      });
      companiesUpdated = result.count;
    }

    res.json({ success: true, plan: updated, companies_updated: companiesUpdated });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao atualizar plano.' });
  }
}

async function deletePlan(req, res) {
  try {
    const plan = await prisma.plan.findUnique({ 
      where: { id: req.params.id },
      include: { _count: { select: { companies: true } } }
    });
    
    if (!plan) {
      return res.status(404).json({ error: 'Plano não encontrado.' });
    }

    if (plan._count.companies > 0) {
      return res.status(400).json({ error: 'Não é possível excluir plano com empresas vinculadas.' });
    }

    await prisma.plan.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao excluir plano.' });
  }
}

module.exports = {
  listCompanies,
  getCompany,
  createCompany,
  updateCompany,
  deleteCompany,
  listPlans,
  createPlan,
  updatePlan,
  deletePlan
};

const { prisma } = require('../config/database');

async function findAll(companyId) {
  return prisma.instance.findMany({
    where: { company_id: companyId }
  });
}

async function findById(id, companyId) {
  return prisma.instance.findFirst({
    where: { id, company_id: companyId }
  });
}

async function validateUser(userId, companyId) {
  if (userId && !await prisma.user.findFirst({ where: { id: userId, company_id: companyId, role: { not: 'removed' } }, select: { id: true } })) {
    throw Object.assign(new Error('Atendente nao pertence a empresa.'), { status: 400 });
  }
}
// Conexao arquivada: desligada, com todas as conversas guardadas, e fora do limite
// de conexoes do plano. Pode ser reativada depois (ex.: chip passado a outro vendedor).
const ARCHIVED = 'archived';
const ACTIVE = { status: { not: ARCHIVED } };
const LIMIT_ERROR = 'Limite de conexões WhatsApp atingido. Arquive ou exclua uma conexão, ou faça upgrade do plano.';

async function assertRoom(tx, companyId) {
  const company = await tx.company.findUnique({ where: { id: companyId } });
  if (!company || await tx.instance.count({ where: { company_id: companyId, ...ACTIVE } }) >= company.max_instances) throw Object.assign(new Error(LIMIT_ERROR), { status: 403 });
}

async function create(instance, companyId) {
  await validateUser(instance.user_id, companyId);
  return require('../services/salesRotationService').withCompanyLock(companyId, async tx => {
  await assertRoom(tx, companyId);
  return tx.instance.create({
    data: {
      id: instance.id,
      name: instance.name,
      phone: instance.phone || null,
      status: instance.status || 'disconnected',
      user_id: instance.user_id || null,
      company_id: companyId
    }
  });
  });
}

// Conversas nunca sao apagadas por aqui: conexao com conversas e arquivada.
async function remove(id, companyId) {
  if (await prisma.chat.findFirst({ where: { instance_id: id, company_id: companyId }, select: { id: true } })) {
    return (await archive(id, companyId)) ? 'archived' : null;
  }
  const result = await prisma.instance.deleteMany({ where: { id, company_id: companyId } });
  return result.count > 0 ? 'deleted' : null;
}

async function archive(id, companyId) {
  const result = await prisma.instance.updateMany({ where: { id, company_id: companyId }, data: { status: ARCHIVED, phone: null } });
  return result.count > 0;
}

// Volta a ocupar uma vaga do plano; recusa se o limite estiver cheio.
async function reactivate(id, companyId) {
  return require('../services/salesRotationService').withCompanyLock(companyId, async tx => {
    const existing = await tx.instance.findFirst({ where: { id, company_id: companyId } });
    if (!existing || existing.status !== ARCHIVED) return existing;
    await assertRoom(tx, companyId);
    return tx.instance.update({ where: { id }, data: { status: 'disconnected' } });
  });
}

async function updateStatus(id, status, phone, companyId) {
  const existing = await prisma.instance.findFirst({
    where: { id, company_id: companyId }
  });
  if (!existing) return null;
  // Evento atrasado do WhatsApp nao desarquiva a conexao.
  if (existing.status === ARCHIVED) return existing;

  const data = {
    status,
    phone
  };

  return prisma.instance.update({
    where: { id },
    data
  });
}

async function updateUser(id, userId, companyId) {
  await validateUser(userId, companyId);
  const existing = await prisma.instance.findFirst({
    where: { id, company_id: companyId }
  });
  if (!existing) return null;

  return prisma.instance.update({
    where: { id },
    data: {
      user_id: userId || null
    }
  });
}

async function getUserInstanceIds(user, companyId) {
  if (!user || !prisma.instance) return [];
  if (['admin', 'supervisor', 'superadmin'].includes(user.role)) return [];

  const instances = await prisma.instance.findMany({
    where: { company_id: companyId, user_id: user.id }, select: { id: true }
  });
  return instances.map(i => i.id);
}

module.exports = {
  ARCHIVED,
  ACTIVE,
  findAll,
  findById,
  create,
  remove,
  archive,
  reactivate,
  updateStatus,
  updateUser,
  getUserInstanceIds
};

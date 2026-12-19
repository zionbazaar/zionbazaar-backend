const AdminAuditLog = require('../models/AdminAuditLog');

const MAX_AUDIT_LOG_ENTRIES = 1000;

async function pruneOverflowAuditLogs() {
  try {
    const total = await AdminAuditLog.countDocuments();
    if (total > MAX_AUDIT_LOG_ENTRIES) {
      const overflow = total - MAX_AUDIT_LOG_ENTRIES;
      const oldest = await AdminAuditLog.find({})
        .sort({ createdAt: 1 })
        .limit(overflow)
        .select('_id')
        .lean();
      if (oldest.length > 0) {
        await AdminAuditLog.deleteMany({ _id: { $in: oldest.map((doc) => doc._id) } });
      }
    }
  } catch (err) {
    console.warn('[AdminAuditLog] Non-blocking audit prune error:', err.message);
  }
}

/**
 * Record an admin action without ever throwing or blocking the primary mutation.
 */
async function logAdminAction(reqOrActor, { action, module, targetKey = '', summary = '' }) {
  try {
    if (!action || !module) return null;

    const actor = reqOrActor?.user || reqOrActor || {};
    const adminId = actor._id || actor.id || null;
    const adminEmail = String(actor.email || '').trim().toLowerCase();

    const entry = await AdminAuditLog.create({
      adminEmail,
      adminId,
      action: String(action).trim(),
      module: String(module).trim(),
      targetKey: String(targetKey || '').trim(),
      summary: String(summary || '').trim().slice(0, 500)
    });

    // Prune oldest overflow entries in background without blocking the API response
    void pruneOverflowAuditLogs();

    return entry;
  } catch (err) {
    console.warn('[AdminAuditLog] Non-blocking audit log error:', err.message);
    return null;
  }
}

module.exports = {
  logAdminAction,
  MAX_AUDIT_LOG_ENTRIES
};

const mongoose = require('mongoose');

const adminAuditLogSchema = new mongoose.Schema(
  {
    adminEmail: { type: String, default: '', trim: true, lowercase: true },
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    action: { type: String, required: true, trim: true },
    module: { type: String, required: true, trim: true },
    targetKey: { type: String, default: '', trim: true },
    summary: { type: String, default: '', trim: true }
  },
  { timestamps: true }
);

adminAuditLogSchema.index({ createdAt: -1 });
adminAuditLogSchema.index({ module: 1, createdAt: -1 });

module.exports = mongoose.model('AdminAuditLog', adminAuditLogSchema);

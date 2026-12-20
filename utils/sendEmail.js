const nodemailer = require('nodemailer');

const sendEmail = async (options) => {
  const smtpUser = (
    process.env.SMTP_MAIL ||
    process.env.EMAIL_USER ||
    process.env.SMTP_USER ||
    ''
  ).trim();
  const smtpPass =
    process.env.SMTP_PASSWORD ||
    process.env.EMAIL_PASS ||
    process.env.SMTP_PASS ||
    '';

  if (!smtpUser || !smtpPass) {
    throw new Error('SMTP credentials are not configured');
  }

  const smtpHost = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const rawPort = Number(process.env.SMTP_PORT);
  const smtpPort = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 465;
  const smtpService = (
    process.env.SMTP_SERVICE ||
    (smtpHost === 'smtp.gmail.com' ? 'gmail' : '')
  ).trim();

  const transportConfig = {
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
  };

  if (smtpService) {
    transportConfig.service = smtpService;
  }

  const transporter = nodemailer.createTransport(transportConfig);

  const fromName = (process.env.SMTP_FROM_NAME || 'ZionBazaar').trim();
  const fromEmail = (process.env.SMTP_FROM_EMAIL || smtpUser).trim();
  const mailOptions = {
    from: `${fromName} <${fromEmail}>`,
    to: options.email,
    subject: options.subject,
    html: options.message,
  };

  if (options.text) {
    mailOptions.text = options.text;
  }

  await transporter.sendMail(mailOptions);
};

module.exports = sendEmail;

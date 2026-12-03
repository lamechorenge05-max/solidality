// ══════════════════════════════════════════════════════════════════
//  SOLIDARITY CYBER — db.js
//  Mongo connection + models (Service, Order, Settings, EmailLog)
//  + first-boot seeding of the default service catalogue.
// ══════════════════════════════════════════════════════════════════
const mongoose = require('mongoose');

// ── Service ───────────────────────────────────────────────────────
// One document per service offering. Admin can CRUD these.
const ServiceSchema = new mongoose.Schema({
  name:        { type: String, required: true, trim: true },
  slug:        { type: String, unique: true, required: true, index: true },
  category:    { type: String, default: 'General', trim: true, index: true },
  description: { type: String, default: '', trim: true },
  price:       { type: Number, required: true, default: 0, min: 0 },
  payMode:     { type: String, enum: ['default', 'prepay', 'postpay'], default: 'default' },
  active:      { type: Boolean, default: true, index: true },
  order:       { type: Number, default: 0 },
}, { timestamps: true });

// ── Order ─────────────────────────────────────────────────────────
// Everything the client submitted + payment state + lifecycle.
const OrderSchema = new mongoose.Schema({
  ref: { type: String, unique: true, required: true, index: true },

  client: {
    name:  { type: String, required: true, trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    phone: { type: String, required: true, trim: true },   // normalised 254…
  },

  serviceId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Service', index: true },
  serviceName: { type: String, required: true },           // denormalised snapshot
  price:       { type: Number, required: true, min: 0 },

  description:  { type: String, required: true },
  requirements: { type: String, default: '' },

  payMode:       { type: String, enum: ['prepay', 'postpay'], required: true },
  paymentStatus: {
    type: String,
    enum: ['pending', 'paid', 'failed', 'expired', 'refunded'],
    default: 'pending',
    index: true,
  },
  orderStatus: {
    type: String,
    enum: ['new', 'in_progress', 'completed', 'cancelled'],
    default: 'new',
    index: true,
  },

  // M-Pesa linkage
  checkoutRequestId: { type: String, index: true, sparse: true },
  merchantRequestId: String,
  mpesaReceipt:      String,
  amountPaid:        Number,

  adminNotes:  { type: String, default: '' },
  completedAt: Date,
  history: [{
    action: String,
    note:   String,
    at:     { type: Date, default: Date.now },
  }],
}, { timestamps: true });

OrderSchema.index({ createdAt: -1 });

// ── Settings (singleton, key = 'main') ────────────────────────────
// Everything admin can configure from the dashboard.
const SettingsSchema = new mongoose.Schema({
  key: { type: String, unique: true, default: 'main' },

  // Business
  businessName:  { type: String, default: 'Solidarity Cyber' },
  tagline:       { type: String, default: 'Instant Online Cyber Services' },
  whatsapp:      { type: String, default: '0740657954' },
  contactEmail:  { type: String, default: '' },
  adminEmails:   { type: [String], default: [] },   // where "new order" emails go

  // Payment flow defaults
  defaultPayMode:           { type: String, enum: ['prepay', 'postpay'], default: 'postpay' },
  allowClientChoosePayMode: { type: Boolean, default: true },

  // Brevo sender (overrides env if set)
  brevoSenderEmail: String,
  brevoSenderName:  String,

  // Email templates — mustache-ish {{var}} placeholders
  emailNewOrderSubject:        { type: String, default: 'New order {{ref}} — {{service}} (KES {{price}})' },
  emailNewOrderBody:           { type: String, default: NEW_ORDER_HTML() },
  emailClientReceivedSubject:  { type: String, default: 'Order received — {{ref}}' },
  emailClientReceivedBody:     { type: String, default: CLIENT_RECEIVED_HTML() },
  emailClientPaidSubject:      { type: String, default: 'Payment received — {{ref}}' },
  emailClientPaidBody:         { type: String, default: CLIENT_PAID_HTML() },
  emailClientCompletedSubject: { type: String, default: 'Order {{ref}} completed' },
  emailClientCompletedBody:    { type: String, default: CLIENT_COMPLETED_HTML() },
}, { timestamps: true });

// ── EmailLog ──────────────────────────────────────────────────────
// Every send attempt, for the admin "Email Log" panel.
const EmailLogSchema = new mongoose.Schema({
  to:      { type: String, required: true },
  subject: String,
  type:    String,   // admin_new_order | client_received | client_paid | client_completed | custom
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
  status:  { type: String, enum: ['sent', 'failed'], default: 'sent', index: true },
  error:   String,
}, { timestamps: true });

EmailLogSchema.index({ createdAt: -1 });

const Service  = mongoose.model('Service',  ServiceSchema);
const Order    = mongoose.model('Order',    OrderSchema);
const Settings = mongoose.model('Settings', SettingsSchema);
const EmailLog = mongoose.model('EmailLog', EmailLogSchema);

// ══════════════════════════════════════════════════════════════════
//  Default service catalogue — seeded once, on an empty DB.
//  [name, category, price]
// ══════════════════════════════════════════════════════════════════
const DEFAULT_SERVICES = [
  // Document & online services
  ['Passport Photos',                               'Documents', 50],
  ['Admission Letter Downloading',                  'Documents', 100],
  ['Printing & Photocopying',                       'Documents', 10],
  ['HELB Application',                              'Documents', 150],
  ['Single Parent Forms (Stamped)',                 'Documents', 200],
  ['Primary & Secondary Leaving Certificates',      'Documents', 100],
  ['SHA Card Application',                          'Documents', 150],
  ['Affidavit Preparation',                         'Documents', 200],
  ['GP 69 Form (Stamped)',                          'Documents', 250],
  ['NSSF Card Application',                         'Documents', 150],
  ['KRA Nil Returns Filing',                        'Documents', 200],
  ['KRA Employed Returns Filing',                   'Documents', 300],
  ['TSC Certificate Download & Retrieval',          'Documents', 200],
  ['TSC Number Registration & Application',         'Documents', 500],
  ['Police Clearance / Certificate of Good Conduct','Documents', 500],
  ['Birth Certificate Registration',                'Documents', 300],
  ['CV Writing & Revamp',                           'Documents', 400],
  ['Job Cover Letter Writing',                      'Documents', 200],
  ['Typing Services',                               'Documents', 100],
  ['General Document Editing',                      'Documents', 150],
  ['Poster Design',                                 'Documents', 500],
  // Windows update & installation
  ['Windows 10 / 11 Installation',                  'Windows',   500],
  ['Drivers Update',                                'Windows',   300],
  ['System Optimization',                           'Windows',   300],
  ['PC Setup & Configuration',                      'Windows',   500],
  // Office installation
  ['Microsoft Office 2019 / 2021',                  'Office',    500],
  ['Office 365',                                    'Office',    500],
  ['Word / Excel / PowerPoint',                     'Office',    300],
  ['Outlook / Access / OneNote',                    'Office',    300],
];

function slugify(name, suffix) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') + '-' + suffix;
}

// ── Connect + seed ────────────────────────────────────────────────
async function connectDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI missing');

  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS:          45_000,
  });
  console.log('✅ MongoDB connected');

  // Singleton settings document
  const settings = await Settings.findOne({ key: 'main' });
  if (!settings) {
    await Settings.create({ key: 'main' });
    console.log('✅ Default settings created');
  }

  // Seed catalogue only if empty — never overwrite admin changes
  if ((await Service.countDocuments()) === 0) {
    const docs = DEFAULT_SERVICES.map(([name, category, price], i) => ({
      name,
      slug:     slugify(name, i),
      category,
      price,
      order:    i,
      active:   true,
      payMode:  'default',
    }));
    await Service.insertMany(docs);
    console.log(`✅ Seeded ${docs.length} services`);
  }

  // Helpful indexes created lazily on first query
  return mongoose.connection;
}

// ══════════════════════════════════════════════════════════════════
//  Default email templates
//  Placeholders available in each context are documented in mailer.js
// ══════════════════════════════════════════════════════════════════
function NEW_ORDER_HTML() {
  return `
<h2 style="margin:0 0 12px;">New order received</h2>
<p><strong>Ref:</strong> {{ref}}<br>
<strong>Service:</strong> {{service}}<br>
<strong>Price:</strong> KES {{price}}<br>
<strong>Payment mode:</strong> {{payMode}}</p>
<p><strong>Client:</strong> {{client_name}}<br>
<strong>Email:</strong> {{client_email}}<br>
<strong>Phone:</strong> {{client_phone}}</p>
<p><strong>Description:</strong><br>{{description}}</p>
<p><strong>Requirements:</strong><br>{{requirements}}</p>
<hr style="border:none;border-top:1px solid #e2e8f0;margin:20px 0;">
<p style="font-size:13px;color:#64748b;">Open the admin dashboard to update or complete this order.</p>`;
}

function CLIENT_RECEIVED_HTML() {
  return `
<h2 style="margin:0 0 12px;">We received your order</h2>
<p>Hi {{client_name}},</p>
<p>Your order <strong>{{ref}}</strong> for <strong>{{service}}</strong> has been received. We'll be in touch shortly.</p>
<p>Amount: <strong>KES {{price}}</strong></p>
<p>Thank you for choosing us.</p>`;
}

function CLIENT_PAID_HTML() {
  return `
<h2 style="margin:0 0 12px;">Payment confirmed</h2>
<p>Hi {{client_name}},</p>
<p>We received <strong>KES {{price}}</strong> for order <strong>{{ref}}</strong>.</p>
<p>M-Pesa receipt: <strong>{{receipt}}</strong></p>
<p>We'll now work on your order and notify you when it's complete.</p>`;
}

function CLIENT_COMPLETED_HTML() {
  return `
<h2 style="margin:0 0 12px;">Your order is complete</h2>
<p>Hi {{client_name}},</p>
<p>Your order <strong>{{ref}}</strong> ({{service}}) is now complete.</p>
<p>{{adminNotes}}</p>
<p>Thank you for choosing us!</p>`;
}

module.exports = { connectDB, Service, Order, Settings, EmailLog };

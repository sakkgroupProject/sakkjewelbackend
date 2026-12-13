# SAKK JEWEL ERP — Multi-Tenant SaaS Backend (`sakkjewelbackend`)

> **Production-Grade Jewellery ERP API Engine**  
> Built with **Node.js**, **Express 5**, **PostgreSQL + Prisma 7**, **Bull/Redis**, and **Double-Entry Financial & Dual-Metal Accounting**.

---

## Core Architecture & Modules (30 Modules, 400+ Endpoints)

SAKK JEWEL ERP enforces **server-side multi-tenant & branch isolation** across every query, document sequence, and stock movement:

1. **SaaS Platform & Tenancy (`platform`, `tenant`, `branch`, `store`, `subscription`)**
   - Self-service shop onboarding, plan/feature entitlements, branch/user quotas, tenant JSON export, backup snapshot & checksum verification, and Super Admin controls.
2. **Auth, RBAC & Security (`auth`, `user`)**
   - JWT access/refresh tokens with server-side `UserSession` revocation, 16 roles + 50+ action permissions, dynamic branch manager OTP approvals, RFC 6238 Base32 HMAC-SHA1 2FA TOTP, HMAC-SHA256 Razorpay webhooks (`req.rawBody`), and rate limiting.
3. **Jewellery Inventory, Pricing & Hallmarking (`product`, `gold-rate`, `diamond-rate`, `category`, `audit`)**
   - Purity & fine-gold math (`purityHelper.js`), 22K derived gold rates, 4C diamond rate cards, atomic conditional stock updates (`InventoryBalance`), reservation holds, inter-branch stock transfers, physical stock audits, and BIS AHC Hallmarking batches (`[A-Z0-9]{6}` Gold/Silver HUID validation).
4. **POS Billing, Returns, Schemes & Credit Memos (`pos-order`, `scheme`, `credit-memo`, `repair`, `imitation-sale`, `gold-bar-sale`, `order`, `payment`, `invoice`)**
   - Live cart pricing (Gold/Silver/Diamond mixed carts, making charges, wastage, scheme lock), `PAN > ₹2L` compliance, intra-state CGST/SGST vs inter-state IGST, offline `clientRequestId` idempotency, frozen invoice sales returns & QC (`restocked`/`damaged`/`melted`), layaway/approval memos, gift vouchers, gold savings schemes, old-gold exchange credit memos, bullion & imitation sales.
5. **Procurement, Wholesale & Karigar Manufacturing (`vendor-purchase`, `manufacturing`)**
   - Vendors, POs, partial GRN, QC quarantine, purchase returns/debit notes, loose stone parcels (`opening + received - issued = closing`), wholesale dealers, fixed/unfixed rate metal contracts, Gold Metal Loans (GML), Design Master (CAD/BOM), multi-karigar job cards, wastage reconciliation & scrap return.
6. **Accounting, GST & BI Reporting (`accounting`, `reports`)**
   - Automatic double-entry GL (`AccountingEntry`, `ChartOfAccount`), Trial Balance, P&L, Balance Sheet, Cash Flow, branch cashbooks, bank statement reconciliation, Customer/Vendor/Karigar ledgers, `GSTR-1`, `GSTR-3B`, e-Invoice JSON, TDS/TCS (`206AA`/`206CC`), Petty Cash, Fiscal Period locks, and statistical BI dead-stock/margin alerts.

---

## Transaction Flow

```text
Client Request
  ──► Helmet / CORS / Rate Limiter / JSON + RawBody Parser
  ──► authenticate (JWT + live UserSession check)
  ──► resolveTenantContext (membership + active branch validation)
  ──► checkPermission / requireActiveSubscription
  ──► Controller / Service ($transaction + Atomic Stock + GL Posting + Audit)
  ──► PostgreSQL (Prisma 7 + @prisma/adapter-pg)
```

---

## Local Setup & Running

### Prerequisites
- Node.js `>= 18`
- PostgreSQL (e.g. Neon or local Postgres)
- Redis *(optional — set `DISABLE_QUEUES=true` if running without Redis)*

### 1. Install & Generate Prisma Client
```bash
npm install
npx prisma generate
```

### 2. Configure `.env`
Create `backend/.env` (never commit `.env` to Git):
```env
NODE_ENV=development
PORT=5000
API_VERSION=v1
IS_SANDBOX=false
DISABLE_QUEUES=true

DATABASE_URL="postgresql://USER:PASSWORD@HOST/DB?sslmode=require"
JWT_ACCESS_SECRET="replace-with-strong-secret"
JWT_REFRESH_SECRET="replace-with-strong-refresh-secret"
CORS_ORIGINS="http://localhost:5173,http://localhost:5174"
POS_URL="http://localhost:5174"

# Optional external integrations
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
AWS_S3_BUCKET=
CLOUDFRONT_URL=
SMTP_HOST=
SMTP_PORT=465
SMTP_USER_CUSTOMER=
SMTP_PASS_CUSTOMER=
SMTP_USER_OPS=
SMTP_PASS_OPS=
WAPPIE_ACCESS_TOKEN=
```

### 3. Sync Database & Seed Platform Data
```bash
npx prisma db push
node scripts/seed-erp.js
```

### 4. Start Server & Run Tests
```bash
# Development (with nodemon)
npm run dev

# Production
npm start

# Run full offline automated test suite (97 tests across all 30 modules)
node --test tests/*.test.js
```

---

## Folder Structure
```text
backend/
├── app.js                  # Express middleware, CORS, Helmet, health & routes
├── server.js               # Cluster/HTTP entrypoint & graceful shutdown
├── config/                 # Prisma 7 pg adapter, S3, Razorpay, Redis/Cache
├── jobs/                   # Bull queues (email, order status, product views)
├── middlewares/            # Auth, tenant isolation, RBAC, uploads, errors
├── modules/                # 30 isolated domain modules (routes/controllers/services)
├── prisma/                 # schema.prisma (97 models) & rls.sql
├── routes/index.js         # Central /api/v1 router & webhook mount
├── scripts/                # Seed & admin bootstrap scripts
├── tests/                  # In-memory mockHarness + 97 automated tests
└── utils/                  # Purity math, invoice generators, TOTP, crypto OTP, PDF
```

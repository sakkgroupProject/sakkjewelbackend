-- SAKK JEWEL ERP — PostgreSQL Row-Level Security (RLS) Policies
-- Defense-in-depth layer alongside backend tenant authorization.
-- Every transaction running tenant operations must set:
--   SET LOCAL app.current_tenant_id = '<tenant-uuid>';
-- Platform-level operations set:
--   SET LOCAL app.is_platform_admin = 'true';

-- Ensure non-BYPASSRLS application role exists so FORCE ROW LEVEL SECURITY is enforced
-- even when the primary migration/connection user (e.g. neondb_owner) has BYPASSRLS.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sakk_app_role') THEN
    CREATE ROLE sakk_app_role NOLOGIN NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT sakk_app_role TO %I', current_user);
END $$;

GRANT USAGE ON SCHEMA public TO sakk_app_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sakk_app_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sakk_app_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sakk_app_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO sakk_app_role;

DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'TenantSetting',
    'TenantRole',
    'TenantMembership',
    'Subscription',
    'SubscriptionInvoice',
    'SubscriptionPayment',
    'BranchInvoiceSettings',
    'InvoiceSequence',
    'User',
    'UserSession',
    'Product',
    'Category',
    'Store',
    'InventoryBalance',
    'StockTransfer',
    'StockMovement',
    'POSOrder',
    'ImitationSale',
    'GoldBarSale',
    'CustomerLedger',
    'CreditMemo',
    'Cashbook',
    'AccountingEntry',
    'Order',
    'CustomOrder',
    'Invoice',
    'Vendor',
    'PurchaseOrder',
    'VendorLedger',
    'Expense',
    'Review',
    'Banner',
    'Coupon',
    'Contact',
    'GoldRate',
    'SchemeGoldRate',
    'DiamondRate',
    'Scheme',
    'SchemeInstallment',
    'Repair',
    'Audit',
    'POSOrderReturn',
    'PurchaseReturn',
    'StockAudit',
    'Karigar',
    'ManufacturingOrder',
    'ChartOfAccount',
    'FiscalPeriod',
    'JournalVoucher',
    'LooseStoneParcel',
    'RawMetalStock',
    'TagPrintLog',
    'ShowroomCounter',
    'CounterSession',
    'MetalAccount',
    'BankStatementEntry',
    'CustomerAppointment',
    'CustomerComplaint',
    'SupportTicket',
    'DesignMaster',
    'EmployeeAttendance',
    'EmployeeLeave',
    'GiftVoucher',
    'GoldMetalLoan',
    'HallmarkBatch',
    'MetalRateContract',
    'PayrollRun',
    'SalesTarget',
    'ShowroomMemo',
    'TaxWithholdingEntry',
    'WholesaleDealer'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (
        current_setting(''app.is_platform_admin'', true) = ''true''
        OR (
          NULLIF(current_setting(''app.current_tenant_id'', true), '''') IS NOT NULL
          AND "tenantId" = current_setting(''app.current_tenant_id'', true)
        )
      ) WITH CHECK (
        current_setting(''app.is_platform_admin'', true) = ''true''
        OR (
          NULLIF(current_setting(''app.current_tenant_id'', true), '''') IS NOT NULL
          AND "tenantId" = current_setting(''app.current_tenant_id'', true)
        )
      );',
      tbl
    );
  END LOOP;
END $$;

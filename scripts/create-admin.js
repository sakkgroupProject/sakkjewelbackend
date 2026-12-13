const bcrypt = require('bcryptjs');
const prisma = require('../config/prisma');

async function createSuperAdmin() {
  try {
    const email = process.env.PLATFORM_ADMIN_EMAIL || 'superadmin@sakkjewelerp.com';
    const phone = process.env.PLATFORM_ADMIN_PHONE || '9999999999';
    const rawPassword = process.env.PLATFORM_ADMIN_PASSWORD || 'SakkAdmin@2026!';

    const existing = await prisma.platformUser.findUnique({ where: { email } });
    if (existing) {
      console.log(`Platform Super Admin ${email} already exists.`);
      process.exit(0);
    }

    const hashedPassword = await bcrypt.hash(rawPassword, 10);
    const superadmin = await prisma.platformUser.create({
      data: {
        name: 'SAKK JEWEL Super Admin',
        email,
        phone,
        password: hashedPassword,
        role: 'platform_super_admin',
        isActive: true
      }
    });

    console.log('\nPlatform Super Admin created successfully!');
    console.log(`Email:    ${superadmin.email}`);
    console.log(`Role:     ${superadmin.role}\n`);
  } catch (error) {
    console.error('Failed to create platform super admin:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

createSuperAdmin();

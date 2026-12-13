const crypto = require('crypto');
const prisma = require('../../config/prisma');
const logger = require('../../utils/logger');

/**
 * Update user loyalty points and tier
 * @param {string} userId
 * @param {number} amountPaid - Final amount spent
 * @returns {Promise<User>}
 */
const awardPointsPrisma = async (userId, amountPaid, tx = null, tenantId = null) => {
    const validAmount = Number(amountPaid) || 0;
    const pointsToAward = Math.floor(validAmount / 1000);
    if (isNaN(pointsToAward) || pointsToAward <= 0) return;

    const db = tx || prisma;
    const user = await db.user.findFirst({ where: { id: userId, ...(tenantId ? { tenantId } : {}) } });
    if (!user) return;

    // Reset daily points if it's a new day
    const today = new Date().setHours(0, 0, 0, 0);
    const lastUpdate = user.lastPointsUpdateDate ? new Date(user.lastPointsUpdateDate).setHours(0, 0, 0, 0) : 0;

    let dailyPointsEarned = user.dailyPointsEarned || 0;
    
    if (today > lastUpdate) {
        dailyPointsEarned = 0;
    }

    // Enforce daily cap (e.g., 500 points per day to prevent abuse)
    const DAILY_CAP = 500;
    const remainingCap = Math.max(0, DAILY_CAP - dailyPointsEarned);
    const actualPointsToAward = Math.min(pointsToAward, remainingCap);

    if (actualPointsToAward <= 0) {
        logger.warn(`User ${userId} reached daily loyalty cap. Points ignored.`);
        return user;
    }

    const newPoints = (user.loyaltyPoints || 0) + actualPointsToAward;
    const newDailyPoints = dailyPointsEarned + actualPointsToAward;

    let loyaltyTier = 'Silver';
    if (newPoints >= 500) loyaltyTier = 'Platinum';
    else if (newPoints >= 100) loyaltyTier = 'Gold';

    const updatedUser = await db.user.update({
        where: { id: userId },
        data: {
            loyaltyPoints: newPoints,
            dailyPointsEarned: newDailyPoints,
            loyaltyTier,
            lastPointsUpdateDate: new Date()
        }
    });

    logger.info(`Awarded ${actualPointsToAward} points to user ${userId}. New balance: ${updatedUser.loyaltyPoints}`);
    return updatedUser;
};

// Aliased for backward compatibility if other places call it `awardPoints`
const awardPoints = awardPointsPrisma;

/**
 * Deduct user loyalty points
 */
const deductPoints = async (userId, amountRefunded, tx = null, tenantId = null) => {
    const validAmount = Number(amountRefunded) || 0;
    const pointsToDeduct = Math.floor(validAmount / 1000);
    if (isNaN(pointsToDeduct) || pointsToDeduct <= 0) return;

    const db = tx || prisma;
    const user = await db.user.findFirst({ where: { id: userId, ...(tenantId ? { tenantId } : {}) } });
    if (!user) return;

    const newPoints = Math.max(0, (user.loyaltyPoints || 0) - pointsToDeduct);

    let loyaltyTier = user.loyaltyTier;
    if (newPoints < 100) loyaltyTier = 'Silver';
    else if (newPoints < 500) loyaltyTier = 'Gold';

    const updatedUser = await db.user.update({
        where: { id: userId },
        data: { loyaltyPoints: newPoints, loyaltyTier }
    });

    logger.info(`Deducted ${pointsToDeduct} points from user ${userId}. New balance: ${updatedUser.loyaltyPoints}`);
    return updatedUser;
};

/**
 * Redeem loyalty points
 */
const redeemPoints = async (userId, pointsToRedeem, tx = null, tenantId = null) => {
    const db = tx || prisma;
    const user = await db.user.findFirst({ where: { id: userId, ...(tenantId ? { tenantId } : {}) } });
    if (!user || (user.loyaltyPoints || 0) < pointsToRedeem) {
        throw new Error('Insufficient points');
    }

    const discountAmount = pointsToRedeem * 10;
    const newPoints = user.loyaltyPoints - pointsToRedeem;

    let loyaltyTier = user.loyaltyTier;
    if (newPoints < 100) loyaltyTier = 'Silver';
    else if (newPoints < 500) loyaltyTier = 'Gold';

    await db.user.update({
        where: { id: userId },
        data: { loyaltyPoints: newPoints, loyaltyTier }
    });

    logger.info(`User ${userId} redeemed ${pointsToRedeem} points for ₹${discountAmount} discount`);
    return discountAmount;
};

const getOrCreateReferralCode = async (userId, tenantId = null) => {
    const user = await prisma.user.findFirst({ where: { id: userId, ...(tenantId ? { tenantId } : {}) } });
    if (!user) throw new Error('Customer not found');
    if (user.referralCode) {
        return {
            referralCode: user.referralCode,
            referredById: user.referredById || null,
            loyaltyPoints: user.loyaltyPoints || 0,
            loyaltyTier: user.loyaltyTier || 'Silver'
        };
    }
    const cleanPrefix = String(user.name || 'CUST').replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() || 'CUST';
    const suffix = String(user.phone || user.id).slice(-4).toUpperCase();
    const referralCode = `${cleanPrefix}-${suffix}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const updated = await prisma.user.update({
        where: { id: userId },
        data: { referralCode }
    });
    return {
        referralCode: updated.referralCode,
        referredById: updated.referredById || null,
        loyaltyPoints: updated.loyaltyPoints || 0,
        loyaltyTier: updated.loyaltyTier || 'Silver'
    };
};

const applyReferralCode = async (tenantId, refereeUserId, referralCode, bonusPoints = 50) => {
    const codeClean = String(referralCode || '').trim().toUpperCase();
    if (!codeClean) throw new Error('Referral code is required');

    const bonus = Math.max(10, parseInt(bonusPoints, 10) || 50);

    return await prisma.$transaction(async (tx) => {
        const referee = await tx.user.findFirst({ where: { id: refereeUserId, tenantId } });
        if (!referee) throw new Error('Customer not found in this shop');
        if (referee.referredById) throw new Error('Referral reward already claimed by this customer');

        const referrer = await tx.user.findFirst({
            where: { tenantId, referralCode: { equals: codeClean, mode: 'insensitive' }, deletedAt: null }
        });
        if (!referrer) throw new Error('Invalid referral code for this shop');
        if (referrer.id === referee.id) throw new Error('Self-referral is not allowed');

        const calcTier = (pts) => (pts >= 500 ? 'Platinum' : pts >= 100 ? 'Gold' : 'Silver');
        const nextReferrerPts = (referrer.loyaltyPoints || 0) + bonus;
        const nextRefereePts = (referee.loyaltyPoints || 0) + bonus;

        const [updatedReferrer, updatedReferee] = await Promise.all([
            tx.user.update({
                where: { id: referrer.id },
                data: { loyaltyPoints: nextReferrerPts, loyaltyTier: calcTier(nextReferrerPts) }
            }),
            tx.user.update({
                where: { id: referee.id },
                data: { referredById: referrer.id, loyaltyPoints: nextRefereePts, loyaltyTier: calcTier(nextRefereePts) }
            })
        ]);

        return {
            bonusPointsEach: bonus,
            referrer: { id: updatedReferrer.id, name: updatedReferrer.name, loyaltyPoints: updatedReferrer.loyaltyPoints },
            referee: { id: updatedReferee.id, name: updatedReferee.name, loyaltyPoints: updatedReferee.loyaltyPoints }
        };
    });
};

module.exports = {
    awardPointsPrisma,
    awardPoints,
    deductPoints,
    redeemPoints,
    getOrCreateReferralCode,
    applyReferralCode
};

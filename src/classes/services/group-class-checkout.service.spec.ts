import { BadRequestException } from '@nestjs/common';
import { RevenueArea } from '../../payments/schemas/platform-settings.schema';
import { GroupClassCheckoutService } from './group-class-checkout.service';

/**
 * Checkout is the mirror of fulfilment: it turns a seat into a payment, and
 * the payment turns back into a seat. Its job is to price the seat correctly
 * and to refuse obviously-doomed purchases before taking anyone's money.
 */

const CLASS_ID = '6a987be9584429420c0b223c';
const STUDENT = '6a987be9584429420c0b2299';
const TUTOR = '6a987be9584429420c0b2288';

function makeService(
  overrides: { cls?: any; seatsLeft?: number; free?: boolean } = {},
) {
  const cls = overrides.cls ?? {
    _id: CLASS_ID,
    tutorId: { toString: () => TUTOR },
    title: 'Algebra crash course',
    price: 19.99,
    visibility: 'group',
    status: 'SCHEDULED',
    students: [],
    leftStudents: [],
  };
  const groupClasses: any = {
    loadJoinable: jest.fn().mockResolvedValue(cls),
    seatsLeft: jest.fn().mockResolvedValue(overrides.seatsLeft ?? 5),
    join: jest.fn().mockResolvedValue(cls),
  };
  const payments: any = {
    startPayment: jest.fn().mockResolvedValue({
      paymentId: 'pay-1',
      provider: 'stripe',
      grossMinor: 1999,
      currency: 'USD',
      instruction: { kind: 'redirect', url: 'https://pay' },
    }),
  };
  const settings: any = {
    currency: jest.fn().mockResolvedValue('USD'),
    freeClassesForTesting: jest.fn().mockResolvedValue(overrides.free ?? false),
  };
  const service = new GroupClassCheckoutService(
    groupClasses,
    payments,
    settings,
  );
  return { service, groupClasses, payments, settings };
}

describe('buying a seat', () => {
  it('charges the seat price in minor units, to the class’s tutor', async () => {
    const { service, payments } = makeService();

    await service.startSeatPurchase(CLASS_ID, STUDENT, 'stripe');

    expect(payments.startPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        buyerId: STUDENT,
        sellerId: TUTOR,
        area: RevenueArea.CLASSES,
        referenceId: CLASS_ID,
        amountMinor: 1999,
        providerId: 'stripe',
      }),
    );
  });

  /**
   * Charging for a seat that cannot exist creates a refund, and this platform
   * has no automatic refunds — so the cheap check happens before the money.
   */
  it('refuses to take money for a class with no seats left', async () => {
    const { service, payments } = makeService({ seatsLeft: 0 });

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, 'stripe'),
    ).rejects.toThrow(/full/i);
    expect(payments.startPayment).not.toHaveBeenCalled();
  });

  /**
   * Whether this particular student may join is GroupClassService's judgement
   * (and is tested against a real database there). Checkout's part of the
   * contract is that it asks first and does not charge when the answer is no.
   */
  it('never starts a payment when the student may not join', async () => {
    const { service, groupClasses, payments } = makeService();
    groupClasses.loadJoinable.mockRejectedValue(
      new BadRequestException('You left this class and cannot join it again'),
    );

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, 'stripe'),
    ).rejects.toThrow(/left this class/i);
    expect(payments.startPayment).not.toHaveBeenCalled();
  });

  it('refuses a free class rather than starting a zero payment', async () => {
    const { service, payments } = makeService({
      cls: {
        _id: CLASS_ID,
        tutorId: { toString: () => TUTOR },
        title: 'x',
        price: 0,
        visibility: 'group',
        status: 'SCHEDULED',
        students: [],
        leftStudents: [],
      },
    });

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, 'stripe'),
    ).rejects.toThrow(BadRequestException);
    expect(payments.startPayment).not.toHaveBeenCalled();
  });
});

/**
 * The admin's "free classes for testing" switch. Off, nothing changes and the
 * student pays. On, the student is seated straight away with no payment.
 */
describe('free classes for testing (admin switch)', () => {
  it('switch OFF: the student pays and is not seated by checkout', async () => {
    const { service, payments, groupClasses } = makeService({ free: false });

    const result: any = await service.startSeatPurchase(
      CLASS_ID,
      STUDENT,
      'stripe',
    );

    expect(payments.startPayment).toHaveBeenCalledTimes(1);
    expect(groupClasses.join).not.toHaveBeenCalled();
    expect(result.free).toBeUndefined();
  });

  it('switch OFF: a payment method is required', async () => {
    const { service, payments, groupClasses } = makeService({ free: false });

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, undefined),
    ).rejects.toThrow(/payment method/i);
    expect(payments.startPayment).not.toHaveBeenCalled();
    expect(groupClasses.join).not.toHaveBeenCalled();
  });

  it('switch ON: seats the student and takes no payment', async () => {
    const { service, payments, groupClasses } = makeService({ free: true });

    const result = await service.startSeatPurchase(CLASS_ID, STUDENT, 'stripe');

    expect(result).toEqual({ free: true, classId: CLASS_ID });
    expect(groupClasses.join).toHaveBeenCalledWith(CLASS_ID, STUDENT);
    expect(payments.startPayment).not.toHaveBeenCalled();
  });

  it('switch ON: no payment method is needed', async () => {
    const { service, payments, groupClasses } = makeService({ free: true });

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, undefined),
    ).resolves.toEqual({ free: true, classId: CLASS_ID });
    expect(groupClasses.join).toHaveBeenCalledTimes(1);
    expect(payments.startPayment).not.toHaveBeenCalled();
  });

  it('switch ON: a class with no price can be joined too', async () => {
    const { service, groupClasses } = makeService({
      free: true,
      cls: { _id: CLASS_ID, title: 'Free one', price: 0 },
    });

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, undefined),
    ).resolves.toEqual({ free: true, classId: CLASS_ID });
    expect(groupClasses.join).toHaveBeenCalledTimes(1);
  });

  it('switch ON: a full class is still refused', async () => {
    const { service, groupClasses } = makeService({ free: true, seatsLeft: 0 });

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, undefined),
    ).rejects.toThrow(/full/i);
    expect(groupClasses.join).not.toHaveBeenCalled();
  });

  it('switch ON: the joining rules still apply (left, already enrolled, closed)', async () => {
    const { service, groupClasses } = makeService({ free: true });
    groupClasses.loadJoinable.mockRejectedValue(
      new BadRequestException('You left this class and cannot join it again'),
    );

    await expect(
      service.startSeatPurchase(CLASS_ID, STUDENT, undefined),
    ).rejects.toThrow(/left this class/i);
    expect(groupClasses.join).not.toHaveBeenCalled();
  });
});

import { z } from 'zod';

export const DEALER_STATUSES = ['pending', 'active', 'inactive', 'suspended'];

export const BUSINESS_TYPES = [
  'Proprietorship',
  'Partnership',
  'Private Limited',
  'Limited Liability Partnership',
  'Public Limited',
  'Other',
];

const GST_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/;

const text = (min, max, label) =>
  z
    .string({ error: `${label} is required.` })
    .trim()
    .min(min, min <= 1 ? `${label} is required.` : `${label} must be at least ${min} characters.`)
    .max(max, `${label} must be at most ${max} characters.`);

// Empty strings from forms become null so optional columns stay clean.
const optionalText = (max, label) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().max(max, `${label} must be at most ${max} characters.`).nullable().optional(),
  );

const dealerShape = {
  fullName: text(2, 120, 'Dealer name'),
  contactPerson: text(2, 120, 'Contact person'),
  mobile: z.string({ error: 'Mobile number is required.' }).trim(),
  email: z.string({ error: 'Email is required.' }).trim().toLowerCase().email('Enter a valid email address.').max(200),
  businessName: text(2, 160, 'Business name'),
  businessType: z.enum(BUSINESS_TYPES, { error: 'Choose a business type.' }),
  registrationNumber: optionalText(40, 'Registration number'),
  gstNumber: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toUpperCase() || null : v),
    z.string().regex(GST_RE, 'Enter a valid 15-character GSTIN.').nullable().optional(),
  ),
  address: text(5, 300, 'Business address'),
  city: text(2, 80, 'City'),
  state: text(2, 80, 'State'),
  pinCode: z.string({ error: 'PIN code is required.' }).trim(),
  country: text(2, 80, 'Country').default('India'),
  notes: optionalText(2000, 'Notes'),
  internalRemarks: optionalText(2000, 'Internal remarks'),
  assignedAdminId: z.preprocess((v) => (v === '' ? null : v), z.string().uuid().nullable().optional()),
};

// Mobile and PIN formats depend on the country, so they are checked together.
function checkLocale(data, ctx) {
  const india = (data.country ?? 'India').toLowerCase() === 'india';
  if (data.mobile !== undefined) {
    const ok = india ? /^[6-9]\d{9}$/.test(data.mobile) : /^\+?\d{7,15}$/.test(data.mobile);
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['mobile'],
        message: india ? 'Enter a 10-digit mobile number.' : 'Enter a valid phone number (7 to 15 digits).',
      });
    }
  }
  if (data.pinCode !== undefined) {
    const ok = india ? /^[1-9]\d{5}$/.test(data.pinCode) : /^[A-Za-z0-9 -]{3,10}$/.test(data.pinCode);
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['pinCode'],
        message: india ? 'Enter a 6-digit PIN code.' : 'Enter a valid postal code.',
      });
    }
  }
}

export const createDealerSchema = z
  .object({
    ...dealerShape,
    credentialMode: z.enum(['invite', 'temporary_password'], { error: 'Choose how the dealer gets access.' }),
  })
  .superRefine(checkLocale);

/** Every profile field is required on edit too, so the country-specific checks stay meaningful. */
export const updateDealerSchema = z.object(dealerShape).superRefine(checkLocale);

// API field -> database column, for the fields an admin may edit.
export const EDITABLE_COLUMNS = {
  fullName: 'full_name',
  contactPerson: 'contact_person',
  mobile: 'mobile',
  email: 'email',
  businessName: 'business_name',
  businessType: 'business_type',
  registrationNumber: 'registration_number',
  gstNumber: 'gst_number',
  address: 'address',
  city: 'city',
  state: 'state',
  pinCode: 'pin_code',
  country: 'country',
  notes: 'notes',
  internalRemarks: 'internal_remarks',
  assignedAdminId: 'assigned_admin_id',
};

export const FIELD_LABELS = {
  fullName: 'Dealer name',
  contactPerson: 'Contact person',
  mobile: 'Mobile number',
  email: 'Email',
  businessName: 'Business name',
  businessType: 'Business type',
  registrationNumber: 'Registration number',
  gstNumber: 'GST number',
  address: 'Address',
  city: 'City',
  state: 'State',
  pinCode: 'PIN code',
  country: 'Country',
  notes: 'Notes',
  internalRemarks: 'Internal remarks',
  assignedAdminId: 'Assigned admin',
};

/** Full dealer record for the admin portal. */
export function serializeDealer(d) {
  return {
    id: d.id,
    dealerCode: d.dealer_code,
    fullName: d.full_name,
    contactPerson: d.contact_person,
    mobile: d.mobile,
    email: d.email,
    hasPhoto: !!d.photo_file,
    businessName: d.business_name,
    businessType: d.business_type,
    registrationNumber: d.registration_number,
    gstNumber: d.gst_number,
    address: d.address,
    city: d.city,
    state: d.state,
    pinCode: d.pin_code,
    country: d.country,
    status: d.status,
    statusReason: d.status_reason,
    statusChangedAt: d.status_changed_at,
    hasPassword: !!d.password_hash,
    mustChangePassword: d.must_change_password,
    assignedAdminId: d.assigned_admin_id,
    assignedAdminName: d.assigned_admin_name ?? null,
    lastLoginAt: d.last_login_at,
    activatedAt: d.activated_at,
    notes: d.notes,
    internalRemarks: d.internal_remarks,
    createdByName: d.created_by_name ?? null,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
  };
}

/** What a dealer may see about their own account in the mobile app (no internal remarks). */
export function serializeDealerSelf(d) {
  return {
    id: d.id,
    dealerCode: d.dealer_code,
    fullName: d.full_name,
    contactPerson: d.contact_person,
    mobile: d.mobile,
    email: d.email,
    businessName: d.business_name,
    businessType: d.business_type,
    registrationNumber: d.registration_number,
    gstNumber: d.gst_number,
    address: d.address,
    city: d.city,
    state: d.state,
    pinCode: d.pin_code,
    country: d.country,
    status: d.status,
    mustChangePassword: d.must_change_password,
    lastLoginAt: d.last_login_at,
    memberSince: d.created_at,
  };
}

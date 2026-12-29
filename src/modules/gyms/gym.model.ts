import { Schema, model, Types, type Model, type HydratedDocument } from 'mongoose';
import { invalidateReads } from '../../utils/hotCache';
import { GYM_STATUS, GYM_PLAN_VALUES, type GymStatus, type GymPlanId } from '../../config/constants';
import type { StorageObject } from '../../types/index';

export interface GymBranding {
  primaryColor: string;
  secondaryColor: string;
  logo?: StorageObject;
  cover?: StorageObject;
  tagline: string;
}

export interface GymSettings {
  reminders?: {enabled:boolean; email:boolean; followUp:boolean; time:string; days:number[]};
  timezone: string;
  currency: string;
  allowMemberSelfCheckin: boolean;
  membershipExpiryReminderDays: number;
  workingHours: { open: string; close: string };
  /** Max members / floor capacity (optional). */
  capacity?: number;
}

export interface IGym {
  organizationId?: Types.ObjectId;
  branchCode?: string;
  branchSlot?: number;
  branchInactive?: boolean;
  branchManager?: Types.ObjectId | null;
  employees?: Types.ObjectId[];
  memberWriteToken?: string;
  memberWriteUntil?: Date;
  name: string;
  slug: string;
  owner: Types.ObjectId;
  email?: string;
  phone?: string;
  address?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    pincode?: string;
    country?: string;
  };
  geo?: { lat?: number; lng?: number };
  branding: GymBranding;
  settings: GymSettings;
  status: GymStatus;
  trialEndsAt?: Date;
  /** Paid Fitzenix plan. Null while the gym is on the 14-day trial. */
  plan?: GymPlanId | null;
  planPeriodEnd?: Date;
  planPaidAt?: Date;
  lastPaymentId?: Types.ObjectId | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type GymModel = Model<IGym>;
export type GymDocument = HydratedDocument<IGym>;

const brandingSchema = new Schema<GymBranding>(
  {
    primaryColor: { type: String, default: '#6C5CE7' },
    secondaryColor: { type: String, default: '#00B894' },
    logo: { key: String, url: String },
    cover: { key: String, url: String },
    tagline: { type: String, default: '' },
  },
  { _id: false },
);

const settingsSchema = new Schema<GymSettings>(
  {
    reminders: {type: new Schema({enabled:Boolean,email:Boolean,followUp:Boolean,time:String,days:[Number]}, {_id:false}), default:undefined},
    timezone: { type: String, default: 'Asia/Kolkata' },
    currency: { type: String, default: 'INR' },
    allowMemberSelfCheckin: { type: Boolean, default: true },
    membershipExpiryReminderDays: { type: Number, default: 7, min: 0 },
    workingHours: {
      open: { type: String, default: '06:00' },
      close: { type: String, default: '22:00' },
    },
    capacity: { type: Number, min: 1, max: 100000, default: null },
  },
  { _id: false },
);

const gymSchema = new Schema<IGym, GymModel>(
  {
    memberWriteToken: { type: String, select: false },
    memberWriteUntil: { type: Date, select: false },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
    branchCode: String,
    branchSlot: Number,
    branchInactive: Boolean,
    branchManager: {type:Schema.Types.ObjectId,ref:'User'},
    employees: {type:[Schema.Types.ObjectId],default:undefined,select:false},
    slug: { type: String, required: true, unique: true, lowercase: true, index: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    email: { type: String, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    address: {
      line1: String,
      line2: String,
      city: String,
      state: String,
      pincode: String,
      country: { type: String, default: 'India' },
    },
    geo: { lat: Number, lng: Number },
    branding: { type: brandingSchema, default: () => ({}) },
    settings: { type: settingsSchema, default: () => ({}) },
    status: { type: String, enum: Object.values(GYM_STATUS), default: GYM_STATUS.TRIAL, index: true },
    trialEndsAt: { type: Date },
    plan: { type: String, enum: GYM_PLAN_VALUES, default: null },
    planPeriodEnd: { type: Date },
    planPaidAt: { type: Date },
    lastPaymentId: { type: Schema.Types.ObjectId, ref: 'Payment', default: null },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: { versionKey: false } },
);

gymSchema.index({ deletedAt: 1, status: 1, createdAt: -1 });
gymSchema.index({organizationId:1,branchSlot:1},{unique:true,partialFilterExpression:{branchSlot:{$type:'number'}}});
gymSchema.index({branchCode:1},{unique:true,sparse:true});
gymSchema.index({employees:1},{sparse:true});
invalidateReads(gymSchema, { gymFrom: 'id' });

export const Gym = model<IGym, GymModel>('Gym', gymSchema);
export default Gym;

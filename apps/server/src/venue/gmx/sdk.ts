// @gmx-io/sdk's ES module build imports its own files without extensions, which tsx tolerates and Node's ESM loader
// (so vitest) refuses. Its CommonJS build loads everywhere, so the adapter takes the SDK's runtime from there, once, and
// its types from the published typings. Every other file in this adapter imports the SDK through here.

import { createRequire } from 'node:module';
import type * as Contracts from '@gmx-io/sdk/configs/contracts';
import type * as DataStore from '@gmx-io/sdk/configs/dataStore';
import type * as V2 from '@gmx-io/sdk/v2';

const require = createRequire(import.meta.url);
const v2: typeof V2 = require('@gmx-io/sdk/v2');
const dataStore: typeof DataStore = require('@gmx-io/sdk/configs/dataStore');
const contracts: typeof Contracts = require('@gmx-io/sdk/configs/contracts');

export const { GmxApiSdk, HttpError, PrivateKeySigner, parsePrepareOrderError } = v2;
export type GmxApiSdk = V2.GmxApiSdk;
export type HttpError = V2.HttpError;
export type { IAbstractSigner, IHttp, OrderStatusResponse, PrepareOrderRequest, PrepareOrderResponse } from '@gmx-io/sdk/v2';
export const { maxAllowedSubaccountActionCountKey, SUBACCOUNT_ORDER_ACTION, subaccountActionCountKey, subaccountExpiresAtKey, subaccountListKey } = dataStore;
export const { getContract } = contracts;

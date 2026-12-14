import {readRecord,recordAddress} from './record.mjs';
import {nodeRoute} from './relay-v2.mjs';

// Read the device and legacy accounts at the same finalized slot. A present
// device account takes precedence, even if its signature or terms are invalid.
export function listingQuery(payer,publicUrl) {
  const url=new URL(publicUrl);
  const node=nodeRoute(url.pathname,url.origin)?.node;
  const addresses=[recordAddress(payer)];
  if (node) addresses.unshift(recordAddress(payer,node));
  const options={encoding:'base64',commitment:'finalized'};
  const method=node ? 'getMultipleAccounts' : 'getAccountInfo';
  return {addresses,method,params:[node ? addresses : addresses[0],options]};
}

export function matchesAccount(address,account,genesis,payer,publicUrl) {
  if (!Number.isSafeInteger(account?.lamports) || account.lamports<=0) return false;
  try {
    const listing=readRecord(address,account,genesis);
    return listing.operator===payer && listing.payment===payer && listing.url===publicUrl;
  } catch {
    return false;
  }
}

export function matchesListing(query,result,genesis,payer,publicUrl) {
  const accounts=query.addresses.length===1 ? [result?.value] : result?.value;
  if (!Number.isSafeInteger(result?.context?.slot) || !Array.isArray(accounts) ||
      accounts.length!==query.addresses.length || accounts.some(value=>value===undefined)) {
    throw Error('Incomplete registry response');
  }
  const index=accounts.findIndex(account=>account!==null);
  return index>=0 && matchesAccount(query.addresses[index],accounts[index],genesis,payer,publicUrl);
}

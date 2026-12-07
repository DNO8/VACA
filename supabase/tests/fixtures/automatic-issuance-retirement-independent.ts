import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { Account, Asset, Claimant, hash, Keypair, Networks, Operation, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { createAutomaticIssuanceRetirement as create, type AutomaticIssuanceRetirementControllerDependencies as Deps } from '../../functions/d1-custody/automatic-issuance-retirement.ts';
import { parseInitialIssuanceOutcome } from '../../functions/d1-custody/initial-issuance-outcome.ts';
export const load='d1_load_automatic_issuance_retirement', commit='d1_retire_automatic_issuance_sequence';
export const journals=['d1_load_signed_transaction','d1_load_submission_attempt','d1_load_issuance_outcome'];
export const uuid=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
export function rig(mode='ok') {
  // Same public synthetic seeds and expired TESTNET bounds as the authorized S6 case.
  const [key,service,beneficiary]=[201,202,203].map(i=>Keypair.fromRawEd25519Seed(Buffer.alloc(32,i)));
  const pool=key.publicKey(), actor=service.publicKey(), namespace=uuid(1), request_id=uuid(2), attempt_id=uuid(3), first_ledger=8;
  const scope={actor,pool,namespace,request_id}, base={revision:1,network:'TESTNET' as const,namespace,pool}, binding={...base,request_id};
  const pred=Claimant.predicateBeforeAbsoluteTime('1300');
  const tx=new TransactionBuilder(new Account(pool,'10'),{fee:'500',networkPassphrase:Networks.TESTNET,timebounds:{minTime:0,maxTime:1030}})
    .addOperation(Operation.createClaimableBalance({asset:Asset.native(),amount:'2.0000001',claimants:[new Claimant(beneficiary.publicKey(),pred),new Claimant(pool,Claimant.predicateNot(pred))]})).build();
  assert.equal(tx.timeBounds?.maxTime,'1030'); const unsigned=tx.toXDR(); tx.sign(key); const bytes=tx.toXDR(), transaction_hash=tx.hash().toString('hex');
  const failed=mode==='failed', result=xdr.OperationResult.opInner(xdr.OperationResultTr.createClaimableBalance(failed?xdr.CreateClaimableBalanceResult.createClaimableBalanceUnderfunded():xdr.CreateClaimableBalanceResult.createClaimableBalanceSuccess(xdr.ClaimableBalanceId.fromXDR(tx.getClaimableBalanceId(0),'hex'))));
  const inclusion={sequence:10,hash:'a'.repeat(64),closedAt:1000}, token=((10n<<32n)+4096n).toString(), time='1970-01-01T00:16:40Z';
  const parsed=parseInitialIssuanceOutcome(pool,bytes,{context:{pool,firstLedger:first_ledger,anchor:inclusion},ledger:{sequence:10,hash:inclusion.hash,closed_at:time},transaction:{hash:transaction_hash,ledger:10,created_at:time,source_account:pool,source_account_sequence:tx.sequence,fee_account:pool,fee_charged:'123',max_fee:'500',successful:!failed,operation_count:1,paging_token:token,envelope_xdr:bytes,result_xdr:new xdr.TransactionResult({feeCharged:xdr.Int64.fromString('123'),result:failed?xdr.TransactionResultResult.txFailed([result]):xdr.TransactionResultResult.txSuccess([result]),ext:xdr.TransactionResultExt.fromXDR('AAAAAA==','base64')}).toXDR('base64')}});
  const intent={...binding,kind:'d1_issuance_request_intent',preparation_input:{request_id,payment:{pool}},preparation:{revision:1,state:'allocated',request_id,allocation:{}}};
  const reservation={...binding,kind:'d1_issuance_sequence_reservation',observed_account_sequence:'10',transaction_sequence:tx.sequence,intent};
  const signed_xdr=mode==='unsigned'?unsigned:bytes, common={...binding,transaction_hash,envelope_hash:hash(Buffer.from(signed_xdr,'base64')).toString('hex')};
  const signed={...common,kind:'d1_signed_transaction_journal',authorized_by:beneficiary.publicKey(),snapshot_hash:'b'.repeat(64),signed_xdr,reservation};
  const attempt={...common,kind:'d1_submission_attempt',authorized_by:actor,snapshot_hash:'c'.repeat(64),claimed_at:999,reservation,attempt_id};
  // Removing signatures changes envelope bytes, not the transaction body hash or derived CB ID.
  const observed = mode === 'unsigned' ? { ...parsed, observation: { ...parsed.observation, envelopeXdr: unsigned,
    raw: { ...parsed.observation.raw, transaction: { ...parsed.observation.raw.transaction, envelope_xdr: unsigned } } } } : parsed;
  const outcome_hash='d'.repeat(64), outcome={...common,kind:'d1_issuance_outcome_journal',authorized_by:pool,attempt_id,outcome_hash,observed_outcome:observed};
  const anchor=mode==='same-head'?inclusion:{sequence:12,hash:'e'.repeat(64),closedAt:2000};
  const observation={namespace,pool,networkPassphrase:Networks.TESTNET as const,anchor,sequence:tx.sequence,lastModifiedLedger:10};
  const receipt={...binding,kind:'d1_automatic_issuance_retirement',attempt_id,transaction_hash,outcome_hash,reserved_transaction_sequence:tx.sequence,inclusion,observation};
  const account={...observation,baseFee:'100',baseReserve:'5000000',native:{balance:'100000000',sellingLiabilities:'0'},issuedBalances:[],account:{subentry_count:0,num_sponsoring:0,num_sponsored:0}};
  const head={through_ledger:anchor.sequence,ledger_hash:anchor.hash,closed_at:anchor.closedAt}, start={through_ledger:10,ledger_hash:inclusion.hash,closed_at:1000,cursor:'0'};
  const state={saved:null as unknown,owner:request_id,income:0,history:0}, calls:string[]=[], args={p_actor:actor,p_namespace:namespace,p_pool:pool,p_request_id:request_id};
  const incomeState=()=>({...base,kind:'d1_discovery_state',first_ledger,checkpoint:state.income?{...head,cursor:mode==='income'?token:'0'}:start,coverage_complete:mode!=='income'||!state.income});
  const ok=(data:unknown)=>({data,error:null}), page=(records:readonly unknown[])=>({...head,revision:1 as const,from_cursor:'0',to_cursor:records.length?token:'0'});
  let clock=0;
  const deps:Deps={now(){calls.push('clock');if(mode==='same-head')return 1029;return mode==='stale'||(mode==='ages-out'&&clock++>0)?2030:2029;},client:{async rpc(n,p){
    if(n===load){calls.push(n);assert.deepEqual(p,args);return ok(state.saved);}
    if(n===commit){calls.push(n);assert.deepEqual(p,{...args,p_observation:observation});
      if(mode==='conflict')return {data:null,error:{code:'23505',message:'issuance_retirement_conflict'}};
      if(mode==='throw')throw Error('connection lost'); state.saved=receipt;state.owner='';if(mode==='lost')throw Error('lost acknowledgement');return ok(mode==='bad-reply'?{...receipt,attempt_id:uuid(77)}:receipt);}
    assert.equal(n,'d1_automatic_issuance');const op=String(p.p_operation);calls.push(op);const payload=p.p_payload as Record<string,unknown>;
    assert.deepEqual(p,{...args,p_operation:op,p_payload:payload});if(!op.startsWith('d1_record_'))assert.deepEqual(payload,{});else assert.deepEqual(Object.keys(payload),['p_page']);
    if(journals.includes(op)){const i=journals.indexOf(op);return ok({...binding,kind:`${op.replace('d1_load_','d1_')}_lookup`,[ ['transaction','attempt','outcome'][i] ]:[signed,mode==='no-attempt'?null:attempt,['no-attempt','unknown'].includes(mode)?null:outcome][i]});}
    if(op==='d1_load_discovery_state')return ok(incomeState());
    if(op==='d1_record_discovery_page'){state.income++;return ok({...base,kind:'d1_discovery_page',from_cursor:'0',to_cursor:mode==='income'?token:'0',checkpoint_ledger:anchor.sequence,checkpoint_hash:anchor.hash,page_count:2,record_count:Number(mode==='income')});}
    if(op==='d1_load_transaction_history_state'){if(mode==='revoked')return {data:null,error:{code:'42501',message:'unauthorized_issuance_service_scope'}};return ok({...base,first_ledger,kind:'d1_transaction_history_state',income_state:incomeState(),checkpoint:null,page_count:0,record_count:0,coverage_complete:false});}
    assert.equal(op,'d1_record_transaction_page');state.history++;const count=Number(mode==='history');return ok({...base,first_ledger,authorized_by:beneficiary.publicKey(),kind:'d1_transaction_page',page:payload.p_page,checkpoint:{...head,cursor:count?token:'0'},page_count:1,record_count:count,page_record_count:count});
  }},source:{async readPage(){calls.push('income');const records=mode!=='income'?[]:[{ledger:10,paging_token:token,operation_id:token,transaction_hash,operation:{kind:'quarantined',reason:'unsupported_operation',sdk_type:14,source:pool,confirmed_at:1000,memo:{type:'none',value:null},raw:{operation:{},transaction:parsed.observation.raw.transaction}} as const}];return {complete:!records.length,page:{...page(records),records}};},
    async readTransactionPageAtCheckpoint(input,from){calls.push('history');assert.deepEqual(input,{pool,firstLedger:first_ledger,checkpoint:{...head,cursor:'0'}});assert.equal(from,'0');const records=mode==='history'?[{...parsed.observation,context:{...parsed.observation.context,anchor}}]:[];return {complete:!records.length,account,page:{...page(records),records}};},
    async readAccountAtCheckpoint(input){calls.push('account');assert.deepEqual(input,{pool,firstLedger:first_ledger,checkpoint:{...head,cursor:'0'}});return account;}}};
  let overrides=0;
  const run=create(scope,Object.assign(deps,{verifyOutcome:()=>{overrides++;return observed;}})); // not a controller dependency; must never bypass SDK verification
  return {run,deps,scope,receipt,state,calls,overrideCalls:()=>overrides};
}

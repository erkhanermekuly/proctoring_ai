"""Run inside API: create an audited policy version preserving existing controls."""
import argparse
import asyncio
from sqlalchemy import select, func
from app.db import SessionFactory
from app.models import Organization, ProctoringPolicy, User, Role
from app.accounts import lock_organization
from app.audit import add_audit_log
from app.session_rules import parse_policy_settings

async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--days', type=int, required=True)
    args = parser.parse_args()
    if not 1 <= args.days <= 3650:
        raise ValueError('Invalid retention')
    async with SessionFactory() as db:
        orgs = list(await db.scalars(select(Organization)))
        if len(orgs) != 1:
            raise ValueError('Expected exactly one organization; select the target explicitly')
        org = orgs[0]
        await lock_organization(db, org.id)
        current = await db.scalar(select(ProctoringPolicy).where(ProctoringPolicy.organization_id==org.id,ProctoringPolicy.is_active.is_(True)))
        if current and current.settings_json.get('retention_days') == args.days:
            print('Active retention already configured');return
        admin = await db.scalar(select(User).join(User.roles).where(User.organization_id==org.id,Role.code=='ADMINISTRATOR').order_by(User.created_at))
        if admin is None:
            raise ValueError('No administrator for audited policy ownership')
        settings = parse_policy_settings(current.settings_json if current else None).model_dump()
        settings['retention_days'] = args.days
        name = current.name if current else 'Production recording retention'
        version = int(await db.scalar(select(func.max(ProctoringPolicy.version)).where(ProctoringPolicy.organization_id==org.id,ProctoringPolicy.name==name)) or 0)+1
        policy = ProctoringPolicy(organization_id=org.id,name=name,version=version,mode=current.mode if current else 'HYBRID',risk_profile=current.risk_profile if current else 'BALANCED',settings_json=settings,created_by=admin.id,is_active=True)
        if current: current.is_active=False
        db.add(policy);await db.flush()
        add_audit_log(db,request=None,action='policy.version_created',object_type='proctoring_policy',organization_id=org.id,object_id=policy.id,new_values={'name':name,'version':version,'settings':settings,'reason':'operator requested 15-day retention'})
        add_audit_log(db,request=None,action='policy.activated',object_type='proctoring_policy',organization_id=org.id,object_id=policy.id,old_values={'policy_id':current.id} if current else None,new_values={'retention_days':args.days,'reason':'production operations setup'})
        await db.commit()
        print(f'Activated policy version {version}; retention {args.days} days; existing attempt snapshots preserved')

asyncio.run(main())

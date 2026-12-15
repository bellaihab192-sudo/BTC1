UPDATE network_profiles
SET logo_uri='/assets/bitcoin-mainnet-logo.svg',
    metadata=metadata || jsonb_build_object(
      'logo_source','user-provided-reference',
      'logo_asset_format','svg-derived'
    ),
    updated_at=now()
WHERE network_key='bitcoin-mainnet';

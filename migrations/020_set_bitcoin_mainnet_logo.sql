UPDATE network_profiles
SET logo_uri='/assets/bitcoin-mainnet-logo.svg',
    metadata=metadata || jsonb_build_object(
      'logo_source','user-approved-upload',
      'logo_source_file','1000431965.png',
      'logo_source_sha256','c16d3b84acfce05678568fe412bb82a02767cd91bf9fc151ce3478c3e005cce0'
    ),
    updated_at=now()
WHERE network_key='bitcoin-mainnet';

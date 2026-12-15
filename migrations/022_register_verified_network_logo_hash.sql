-- Register the SHA-256 of the exact SVG asset committed at assets/bitcoin-mainnet-logo.svg.
UPDATE network_profiles
SET logo_sha256='dccacf16ebd34d23869626ca652f66f1c4c32cbbd6d8a0630f5f8a85c25805ca',
    updated_at=now()
WHERE network_key='bitcoin-mainnet'
  AND logo_uri='/assets/bitcoin-mainnet-logo.svg';

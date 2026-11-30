# Desktop artwork and attribution

Factory bundles optimized derivatives of six public-domain paintings. The application stores
one stable local artwork key per Project, shared with all its members. New Projects receive a
random choice among the least-used artworks in their creator's accessible Projects. Project
managers can change that choice. The application does not hotlink these source images.

## A Seaport at Sunrise

- Artist: Claude Lorrain
- Date: 1674
- Medium: oil on canvas
- Collection: Bavarian State Painting Collections (Alte Pinakothek, Munich), accession 381
- Object: https://commons.wikimedia.org/wiki/File:Claude_Lorrain_-_A_Seaport_at_Sunrise_-_WGA05016.jpg
- Source image: https://upload.wikimedia.org/wikipedia/commons/0/03/Claude_Lorrain_-_A_Seaport_at_Sunrise_-_WGA05016.jpg
- Rights: public domain
- Local key: `seaport-at-sunrise`

## The Harvesters

- Artist: Pieter Bruegel the Elder
- Date: 1565
- Medium: oil on oak
- Collection: The Metropolitan Museum of Art, object 19.164
- Object: https://www.metmuseum.org/art/collection/search/435809
- Source image: https://images.metmuseum.org/CRDImages/ep/original/DP119115.jpg
- Rights: public domain under The Met Open Access policy

## Eruption of Vesuvius 1771 seen from Portici

- Artist: Joseph Wright of Derby
- Date: c. 1774–1776
- Medium: oil on canvas
- Collection: The Huntington Library, Art Museum, and Botanical Gardens
- Object: https://commons.wikimedia.org/wiki/File:Joseph_Wright_of_Derby_-_Vesuvius_from_Portici.jpg
- Source image: https://upload.wikimedia.org/wikipedia/commons/0/00/Joseph_Wright_of_Derby_-_Vesuvius_from_Portici.jpg
- Rights: public domain
- Local key: `vesuvius-from-portici`; the picker uses the shortened title "Eruption of Vesuvius"

## The Gulf of Marseille Seen from L'Estaque

- Artist: Paul Cézanne
- Date: c. 1885
- Medium: oil on canvas
- Collection: The Metropolitan Museum of Art, object 29.100.67
- Object: https://www.metmuseum.org/art/collection/search/435872
- Source image: https://images.metmuseum.org/CRDImages/ep/original/DT1029.jpg
- Rights: public domain under The Met Open Access policy
- Local key: `gulf-of-marseille`; the picker uses the shortened title "The Gulf of Marseille"

## The Grand Canal, Venice, Looking South toward the Rialto Bridge

- Artist: Canaletto (Giovanni Antonio Canal)
- Date: 1730s
- Medium: oil on canvas
- Collection: The Metropolitan Museum of Art, object 2019.141.2
- Object: https://www.metmuseum.org/art/collection/search/438100
- Source image: https://images.metmuseum.org/CRDImages/ep/original/Wrightsman16.jpg
- Rights: public domain under The Met Open Access policy
- Local key: `grand-canal-venice`; the picker uses the shortened title "The Grand Canal, Venice"

## Keelmen Heaving in Coals by Moonlight

- Artist: J. M. W. Turner
- Date: 1835
- Medium: oil on canvas
- Collection: National Gallery of Art, accession 1942.9.86
- Object: https://www.nga.gov/artworks/1225-keelmen-heaving-coals-moonlight
- Source image: https://upload.wikimedia.org/wikipedia/commons/4/45/Joseph_Mallord_William_Turner%2C_Keelmen_Heaving_in_Coals_by_Moonlight%2C_1835%2C_NGA_1225.jpg
- Rights: public domain under the National Gallery of Art Open Access policy
- Local key: `keelmen-by-moonlight`

The new backgrounds use JPEG derivatives with a maximum edge of 2560 pixels and separate
360-pixel picker thumbnails. Each artwork has its own crop, tint and contrast treatment.

## Generated skill covers

The `skills/*.webp` files are newly generated skill-cover illustrations, not derivatives of the six
public-domain paintings above. They comprise seven starter covers and one neutral fallback.
Exact generation prompts are recorded in adjacent `.webp.json` sidecars.

## Generated MCP covers

The `mcp/*.webp` files are separately generated connection illustrations in the same print style.
They use landscape crops for Sentry, Datadog and custom sources. They depict connectivity, not
live authorization or provider endorsements. Exact generation prompts are recorded in adjacent
`.webp.json` sidecars.

## Shared library cover catalog

The `library/` directory contains thirty newly generated illustrations in the established
cut-paper and woodcut print style. Each has a 384 × 512 portrait crop for Skills and a 768 × 512
landscape crop for MCP connections. These are two crops of each illustration, not sixty distinct
generated images. Existing Skill and provider covers remain separate.

Generation used the configured development image API with existing Factory covers as style
references. Each `.webp.json` sidecar records the exact prompt, generation timestamp, source
digest and crop. The application serves the finished local files and never calls an image model.

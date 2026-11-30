import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { PrismaService } from "@/prisma/prisma.service";
import {
  productListInclude,
  releasedProductWhere,
  toProduct,
} from "@/features/products/products.service";
import type { Product } from "@/features/products/products.type";
import type { WishlistToggleResult } from "./wishlist.type";

function isMissingProduct(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2003"
  );
}

@Injectable()
export class WishlistService {
  constructor(private readonly prisma: PrismaService) {}

  // A saved piece stays saved once it is archived; the card just stops offering the cart.
  // A piece whose collection has not opened is not public, so it is left out until it does.
  async list(userId: number): Promise<Product[]> {
    const rows = await this.prisma.wishlistItem.findMany({
      where: { user_id: userId, product: releasedProductWhere() },
      include: { product: { include: productListInclude } },
      orderBy: { created_at: "desc" },
    });
    return rows.map((row) => toProduct(row.product));
  }

  async ids(userId: number): Promise<number[]> {
    const rows = await this.prisma.wishlistItem.findMany({
      where: { user_id: userId, product: releasedProductWhere() },
      select: { product_id: true },
    });
    return rows.map((row) => row.product_id);
  }

  // With `wishlisted` the call is idempotent, so a stale tab cannot flip a piece the wrong way.
  async toggle(
    userId: number,
    productId: number,
    wishlisted?: boolean,
  ): Promise<WishlistToggleResult> {
    // Unreleased pieces read as missing, as they do everywhere else; removing one needs no check.
    if (wishlisted !== false) {
      const product = await this.prisma.product.findFirst({
        where: { id: productId, ...releasedProductWhere() },
        select: { id: true },
      });
      if (!product) {
        throw new NotFoundException("Product not found");
      }
    }
    const isWishlisted = await this.prisma
      .withTransaction(async () => {
        if (wishlisted !== true) {
          const removed = await this.prisma.wishlistItem.deleteMany({
            where: { user_id: userId, product_id: productId },
          });
          if (removed.count > 0 || wishlisted === false) return false;
        }
        // A double tap can race the insert; duplicates are simply skipped.
        await this.prisma.wishlistItem.createMany({
          data: { user_id: userId, product_id: productId },
          skipDuplicates: true,
        });
        return true;
      })
      .catch((error: unknown) => {
        // The piece can be deleted between the check above and the insert.
        if (isMissingProduct(error)) {
          throw new NotFoundException("Product not found");
        }
        throw error;
      });
    const wishlist_count = await this.prisma.wishlistItem.count({
      where: { user_id: userId, product: releasedProductWhere() },
    });
    return {
      product_id: productId,
      is_wishlisted: isWishlisted,
      wishlist_count,
    };
  }

  async remove(userId: number, productId: number): Promise<void> {
    await this.prisma.wishlistItem.deleteMany({
      where: { user_id: userId, product_id: productId },
    });
  }
}
